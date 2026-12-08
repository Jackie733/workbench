import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUp,
  Folder,
  FolderGit2,
  GitBranch,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  DEFAULT_PROJECT_AUTOMATION,
  DEFAULT_PROJECT_ROUTING,
  type HarnessId,
  type OutputLanguage,
  type PrivacyMode,
  type ProjectCheckCommand,
  type RoutingConfig,
} from "../../../core/types.ts";
import { api, type BrowseDirResponse } from "../../api.ts";
import { queryClient, qk, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { Spinner } from "../ui/spinner.tsx";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../ui/tabs.tsx";

const HARNESS_IDS: HarnessId[] = ["codex", "qodercn", "opencode", "agy", "omp"];

function safeRouting(input?: RoutingConfig | null): RoutingConfig {
  return {
    defaultLead: input?.defaultLead?.primary
      ? input.defaultLead
      : DEFAULT_PROJECT_ROUTING.defaultLead,
    sotaLead: input?.sotaLead?.primary
      ? input.sotaLead
      : DEFAULT_PROJECT_ROUTING.sotaLead,
    reviewer: input?.reviewer?.primary
      ? input.reviewer
      : DEFAULT_PROJECT_ROUTING.reviewer,
    autoReview: input?.autoReview ?? DEFAULT_PROJECT_ROUTING.autoReview,
    autoHeal: input?.autoHeal ?? DEFAULT_PROJECT_ROUTING.autoHeal,
  };
}

export function AddProjectModal() {
  const open = useUiStore((s) => s.addProjectOpen);
  const setOpen = useUiStore((s) => s.setAddProjectOpen);
  const selectTask = useUiStore((s) => s.selectTask);
  const showToast = useUiStore((s) => s.showToast);

  const [dirData, setDirData] = useState<BrowseDirResponse | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("local");
  const [loadingDir, setLoadingDir] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const browse = async (targetPath?: string) => {
    setLoadingDir(true);
    setBrowseError(null);
    try {
      const res = await api.browseFs(targetPath);
      setDirData(res);
      setPathInput(res.currentPath ?? "");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "浏览目录失败";
      setBrowseError(msg);
      showToast(msg, "error");
    } finally {
      setLoadingDir(false);
    }
  };

  useEffect(() => {
    if (open) {
      setNameInput("");
      setPrivacyMode("local");
      setBrowseError(null);
      void browse();
    }
  }, [open]);

  const handleAdd = async (targetPath: string) => {
    const cleanRoot = targetPath.trim();
    if (!cleanRoot || busy) return;
    setBusy(true);
    try {
      const res = await api.addHubProject({
        root: cleanRoot,
        name: nameInput.trim() || undefined,
        initPrivacy: privacyMode,
      });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      await queryClient.invalidateQueries({ queryKey: ["project"] });
      await queryClient.invalidateQueries({ queryKey: ["tasks"] });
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
    <Dialog open={open} onOpenChange={(next) => setOpen(next)}>
      <DialogPopup className="max-w-xl" data-testid="add-project-modal">
        <DialogHeader>
          <DialogTitle>添加本地项目</DialogTitle>
          <DialogDescription>
            选择本机 Git 仓库目录并纳管到 Workbench Hub，添加后会自动初始化 v7 工作区配置。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="add-project-path" className="text-xs text-muted-foreground">
              项目目录路径
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="add-project-path"
                data-testid="add-project-path"
                autoFocus
                value={pathInput}
                placeholder="/home/user/code/my-project"
                className="font-mono text-xs"
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void browse(pathInput);
                  }
                }}
              />
              <Button
                type="button"
                variant="outline"
                data-testid="browse-go-btn"
                disabled={loadingDir}
                onClick={() => void browse(pathInput)}
              >
                前往
              </Button>
            </div>
          </div>

          {browseError && (
            <Alert variant="error" className="text-xs">
              <AlertTriangle />
              <AlertDescription className="text-foreground">{browseError}</AlertDescription>
            </Alert>
          )}

          <div className="browse-box" data-testid="fs-browse-list">
            {dirData ? (
              <>
                <div className="browse-head">
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                    {dirData.currentPath}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {dirData.isGitRepo ? (
                      <Badge variant="success" size="sm">
                        <GitBranch className="size-3" />
                        Git 仓库
                      </Badge>
                    ) : (
                      <Badge variant="secondary" size="sm">普通目录</Badge>
                    )}
                    {dirData.workbenchInitialized && (
                      <Badge variant="info" size="sm">已初始化</Badge>
                    )}
                    {dirData.parentPath && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={loadingDir || busy}
                        onClick={() => void browse(dirData.parentPath!)}
                      >
                        <ArrowUp className="size-3.5" />
                        <span>上级</span>
                      </Button>
                    )}
                  </div>
                </div>

                <ScrollArea
                  className="browse-entries h-auto"
                  viewportProps={{ className: "max-h-[220px]" }}
                  overscrollContain
                >
                  {loadingDir ? (
                    <div className="flex items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
                      <Spinner className="size-3.5" />
                      <span>正在读取目录...</span>
                    </div>
                  ) : dirData.entries.length === 0 ? (
                    <div className="p-3 text-center text-xs text-muted-foreground">当前目录下没有子文件夹</div>
                  ) : (
                    dirData.entries.map((entry) => (
                      <div
                        key={entry.path}
                        className="browse-entry"
                        onClick={() => {
                          if (!busy) void browse(entry.path);
                        }}
                      >
                        <span className="browse-entry-name min-w-0 flex-1">
                          {entry.isGitRepo ? (
                            <FolderGit2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <Folder className="size-4 shrink-0 text-muted-foreground" />
                          )}
                          <span className="truncate">{entry.name}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                          {entry.isGitRepo && <Badge variant="success" size="sm">git</Badge>}
                          {entry.workbenchInitialized && <Badge variant="info" size="sm">wb</Badge>}
                          {entry.isGitRepo && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void handleAdd(entry.path)}
                            >
                              选择
                            </Button>
                          )}
                        </span>
                      </div>
                    ))
                  )}
                </ScrollArea>
              </>
            ) : (
              <div className="flex items-center justify-center gap-2 p-5 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>正在加载本地目录...</span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="add-project-name" className="text-xs text-muted-foreground">
                显示名称（可选）
              </Label>
              <Input
                id="add-project-name"
                value={nameInput}
                placeholder="默认使用目录名"
                onChange={(e) => setNameInput(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="add-project-privacy" className="text-xs text-muted-foreground">
                .workbench 隐私模式
              </Label>
              <SimpleSelect
                id="add-project-privacy"
                value={privacyMode}
                onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                options={[
                  { value: "local", label: "本地私有（写入 .git/info/exclude）" },
                  { value: "tracked", label: "团队共享（随仓库 Git 跟踪）" },
                ]}
              />
            </div>
          </div>
        </DialogPanel>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button
            type="button"
            data-testid="add-project-submit-btn"
            disabled={busy || !pathInput.trim()}
            loading={busy}
            onClick={() => void handleAdd(pathInput)}
          >
            添加当前目录
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ProjectSettingsModal() {
  const open = useUiStore((s) => s.settingsOpen);
  const settingsProjectId = useUiStore((s) => s.settingsProjectId);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const showToast = useUiStore((s) => s.showToast);

  const targetProjectId = settingsProjectId ?? activeProjectId;
  const { data: hub } = useHubStateQuery(open);
  const { data: projectData, isLoading: projectLoading, refetch: refetchProject } = useProjectQuery(targetProjectId, open);
  const project = projectData?.project ?? null;

  const [routing, setRouting] = useState<RoutingConfig>(DEFAULT_PROJECT_ROUTING);
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoHeal, setAutoHeal] = useState(true);
  const [autoReview, setAutoReview] = useState(true);
  const [checks, setChecks] = useState<ProjectCheckCommand[]>([]);
  const [setupScript, setSetupScript] = useState("");
  const [previewCommand, setPreviewCommand] = useState("");
  const [idleHours, setIdleHours] = useState(24);
  const [privacyMode, setPrivacyMode] = useState<PrivacyMode>("local");
  const [outputLanguage, setOutputLanguage] = useState<string>("inherit");
  const [saving, setSaving] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [refreshingCli, setRefreshingCli] = useState(false);

  useEffect(() => {
    if (!project) return;
    setRouting(safeRouting(project.routing));
    const auto = project.automation ?? DEFAULT_PROJECT_AUTOMATION;
    setAutoCheck(auto.autoCheck);
    setAutoHeal(auto.autoHeal);
    setAutoReview(auto.autoReview);
    setChecks(project.checks?.commands ?? []);
    setSetupScript(project.worktree?.setupScript ?? "");
    setPreviewCommand(project.worktree?.previewCommand ?? "");
    setIdleHours(project.worktree?.autoCleanupIdleHours ?? 24);
    setPrivacyMode(project.privacyMode ?? "local");
    setOutputLanguage(project.outputLanguage ?? "inherit");
  }, [project, open]);

  const harnesses = hub?.harnesses ?? [];
  const modelsByHarness = useMemo(() => {
    const map = new Map<HarnessId, string[]>();
    for (const h of harnesses) {
      map.set(
        h.id,
        h.models.map((m) => m.id),
      );
    }
    return map;
  }, [harnesses]);

  const hubProjectMeta = hub?.projects.find((p) => p.id === targetProjectId);
  const displayName = project?.name ?? hubProjectMeta?.name ?? "当前项目";

  const handleInitProject = async () => {
    setInitializing(true);
    try {
      await api.initProject({ name: hubProjectMeta?.name, privacyMode: "local" }, targetProjectId);
      await queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      await refetchProject();
      showToast(`已初始化 v7 项目：${displayName}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "初始化失败", "error");
    } finally {
      setInitializing(false);
    }
  };

  const handleSave = async () => {
    if (!project) return;
    setSaving(true);
    try {
      await api.updateProject(
        {
          privacyMode,
          outputLanguage: outputLanguage === "inherit" ? null : (outputLanguage as OutputLanguage),
          routing: {
            ...routing,
            autoReview,
            autoHeal,
          },
          automation: { autoCheck, autoHeal, autoReview },
          checks: { commands: checks.filter((c) => c.name.trim() && c.command.trim()) },
          worktree: {
            setupScript: setupScript.trim() || undefined,
            previewCommand: previewCommand.trim() || undefined,
            autoCleanupIdleHours: Number.isFinite(idleHours) ? Math.max(0, Math.floor(idleHours)) : 24,
          },
        },
        targetProjectId,
      );
      await queryClient.invalidateQueries({ queryKey: qk.project(targetProjectId) });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("项目配置已保存", "success");
      setSettingsOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => setSettingsOpen(next)}>
      <DialogPopup className="max-w-2xl" data-testid="project-settings-modal">
        <DialogHeader>
          <DialogTitle>项目设置 · {displayName}</DialogTitle>
          <DialogDescription>
            配置 3 角色模型路由、L1 后台自动化闭环、透明 Checks 与 Worktree 沙箱。
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {projectLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>加载项目配置...</span>
            </div>
          ) : !project ? (
            <div className="space-y-4 py-2">
              <Alert variant="warning">
                <AlertTriangle />
                <AlertTitle>该项目尚未初始化为 Workbench v7</AlertTitle>
                <AlertDescription>
                  目录 <code className="font-mono text-xs">{projectData?.root || hubProjectMeta?.root || "-"}</code>{" "}
                  尚未创建 v7 项目配置（或仍是旧版数据）。初始化后会写入新的 <code>.workbench/project.json</code>。
                </AlertDescription>
              </Alert>
              <Button loading={initializing} onClick={() => void handleInitProject()}>
                立即初始化项目（v7）
              </Button>
            </div>
          ) : (
            <Tabs defaultValue="routing" className="gap-4">
              <TabsList size="sm">
                <TabsTab value="routing">模型路由与自动化</TabsTab>
                <TabsTab value="checks">Checks 命令</TabsTab>
                <TabsTab value="worktree">Worktree 与通用</TabsTab>
              </TabsList>

              <TabsPanel value="routing" className="space-y-5 text-xs">
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-semibold text-foreground">3 角色模型路由</h4>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      loading={refreshingCli}
                      onClick={async () => {
                        setRefreshingCli(true);
                        try {
                          await api.refreshHarnesses();
                          await queryClient.invalidateQueries({ queryKey: qk.hub });
                          showToast("已重新探测本机 CLI 模型", "info");
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : "探测失败", "error");
                        } finally {
                          setRefreshingCli(false);
                        }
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
                  ).map(([role, label]) => {
                    const currentHarness = routing[role].primary.harness;
                    const currentModel = routing[role].primary.model;
                    const discovered = modelsByHarness.get(currentHarness) ?? [];
                    const modelOptions = Array.from(new Set([currentModel, ...discovered].filter(Boolean))).map((m) => ({
                      value: m,
                      label: m,
                    }));

                    return (
                      <div
                        key={role}
                        className="grid grid-cols-1 items-center gap-2 rounded-xl border border-border/80 bg-muted/20 p-3 sm:grid-cols-[170px_130px_1fr]"
                      >
                        <span className="font-medium text-foreground">{label}</span>
                        <SimpleSelect
                          size="sm"
                          value={currentHarness}
                          options={HARNESS_IDS.map((h) => {
                            const info = harnesses.find((x) => x.id === h);
                            return {
                              value: h,
                              label: info ? `${h}${info.installed ? "" : " (未安装)"}` : h,
                            };
                          })}
                          onValueChange={(nextVal) => {
                            const h = nextVal as HarnessId;
                            const firstModel = modelsByHarness.get(h)?.[0] ?? routing[role].primary.model;
                            setRouting((prev) => ({
                              ...prev,
                              [role]: {
                                ...prev[role],
                                primary: { ...prev[role].primary, harness: h, model: firstModel },
                              },
                            }));
                          }}
                        />
                        {modelOptions.length > 1 ? (
                          <SimpleSelect
                            size="sm"
                            value={currentModel}
                            options={modelOptions}
                            onValueChange={(m) =>
                              setRouting((prev) => ({
                                ...prev,
                                [role]: { ...prev[role], primary: { ...prev[role].primary, model: m } },
                              }))
                            }
                          />
                        ) : (
                          <Input
                            size="sm"
                            value={currentModel}
                            onChange={(e) =>
                              setRouting((prev) => ({
                                ...prev,
                                [role]: { ...prev[role], primary: { ...prev[role].primary, model: e.target.value } },
                              }))
                            }
                            className="font-mono text-xs"
                            placeholder="模型 ID"
                          />
                        )}
                      </div>
                    );
                  })}
                </section>

                <section className="space-y-2.5 rounded-xl border border-border/80 bg-muted/20 p-3.5">
                  <h4 className="font-semibold text-foreground">L1 后台异步闭环</h4>
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <Checkbox checked={autoCheck} onCheckedChange={(v) => setAutoCheck(Boolean(v))} />
                    <span className="text-foreground/90">主程产码后自动运行项目 Checks</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <Checkbox checked={autoHeal} onCheckedChange={(v) => setAutoHeal(Boolean(v))} />
                    <span className="text-foreground/90">Checks 失败时自动修复（上限 2 轮，第 2 轮新会话破局）</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2.5">
                    <Checkbox checked={autoReview} onCheckedChange={(v) => setAutoReview(Boolean(v))} />
                    <span className="text-foreground/90">
                      Checks 通过后自动触发异构 Reviewer 盲审并回插对话（block 由人决定是否修复）
                    </span>
                  </label>
                </section>
              </TabsPanel>

              <TabsPanel value="checks" className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h4 className="font-semibold text-foreground">项目 Checks 命令</h4>
                    <p className="text-muted-foreground">作为透明工程信号展示，永不硬性阻断你的合并与交付。</p>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      setChecks((prev) => [
                        ...prev,
                        { id: `chk-${Date.now().toString(36)}`, name: "Check", command: "", runOnAutoCheck: true },
                      ])
                    }
                  >
                    <Plus className="size-3.5" />
                    <span>添加命令</span>
                  </Button>
                </div>

                {checks.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-border p-5 text-center text-muted-foreground">
                    尚未配置检查命令，点击右上角「添加命令」添加如 <code>bun run typecheck</code> 或 <code>bun test</code>。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {checks.map((c, idx) => (
                      <div key={c.id} className="flex items-center gap-2">
                        <Input
                          size="sm"
                          value={c.name}
                          onChange={(e) =>
                            setChecks((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item)),
                            )
                          }
                          placeholder="名称（如 Typecheck）"
                          className="w-36 shrink-0"
                        />
                        <Input
                          size="sm"
                          value={c.command}
                          onChange={(e) =>
                            setChecks((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, command: e.target.value } : item)),
                            )
                          }
                          placeholder="命令（如 bun run typecheck）"
                          className="flex-1 font-mono text-xs"
                        />
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          title="删除"
                          onClick={() => setChecks((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
              </TabsPanel>

              <TabsPanel value="worktree" className="space-y-4 text-xs">
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-semibold text-foreground">Worktree 隔离与清理</h4>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={async () => {
                        try {
                          const res = await api.recycleWorktrees(0, targetProjectId);
                          showToast(`已回收 ${res.recycled.length} 个零改动空闲 Worktree`, "info");
                        } catch (err) {
                          showToast(err instanceof Error ? err.message : "清理失败", "error");
                        }
                      }}
                    >
                      立即清理空闲 Worktree
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="wt-setup" className="text-xs text-muted-foreground">
                        初始化脚本（setupScript）
                      </Label>
                      <Input
                        id="wt-setup"
                        size="sm"
                        value={setupScript}
                        onChange={(e) => setSetupScript(e.target.value)}
                        placeholder="cp -a --reflink=auto $WORKBENCH_PROJECT_ROOT/node_modules ."
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="wt-preview" className="text-xs text-muted-foreground">
                        沙箱预览命令（previewCommand）
                      </Label>
                      <Input
                        id="wt-preview"
                        size="sm"
                        value={previewCommand}
                        onChange={(e) => setPreviewCommand(e.target.value)}
                        placeholder="bun run dev --port $PORT"
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="wt-idle" className="text-xs text-muted-foreground">
                        空闲零改动回收阈值（小时）
                      </Label>
                      <Input
                        id="wt-idle"
                        size="sm"
                        type="number"
                        min={0}
                        value={String(idleHours)}
                        onChange={(e) => setIdleHours(Number(e.target.value))}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="proj-privacy" className="text-xs text-muted-foreground">
                        .workbench 隐私模式
                      </Label>
                      <SimpleSelect
                        id="proj-privacy"
                        size="sm"
                        value={privacyMode}
                        onValueChange={(v) => setPrivacyMode(v as PrivacyMode)}
                        options={[
                          { value: "local", label: "本地私有（local）" },
                          { value: "tracked", label: "仓库跟踪（tracked）" },
                        ]}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="proj-lang" className="text-xs text-muted-foreground">
                        Agent 输出语言
                      </Label>
                      <SimpleSelect
                        id="proj-lang"
                        size="sm"
                        value={outputLanguage}
                        onValueChange={(v) => setOutputLanguage(v)}
                        options={[
                          { value: "inherit", label: "跟随全局默认" },
                          { value: "zh-CN", label: "简体中文 (zh-CN)" },
                          { value: "en", label: "English (en)" },
                        ]}
                      />
                    </div>
                  </div>
                </section>
              </TabsPanel>
            </Tabs>
          )}
        </DialogPanel>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setSettingsOpen(false)}>
            取消
          </Button>
          {project && (
            <Button type="button" disabled={saving} loading={saving} onClick={() => void handleSave()}>
              保存配置
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
