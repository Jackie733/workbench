import { useEffect, useState } from "react";
import {
  Bell,
  Cpu,
  FolderGit2,
  FolderPlus,
  Globe,
  Moon,
  RefreshCw,
  RotateCcw,
  Settings,
  SlidersHorizontal,
  Sun,
} from "lucide-react";
import type { OutputLanguage } from "../../../core/types.ts";
import { api } from "../../api.ts";
import { getBrowserNotificationPermission } from "../../lib/desktopNotifications.ts";
import { queryClient, qk, useHubStateQuery } from "../../queries.ts";
import { useUiStore, type ThemeMode } from "../../stores/uiStore.ts";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";
import { SettingsDialogLayout, type SettingsNavGroup } from "./SettingsDialogLayout.tsx";

type GlobalSection = "general" | "cli" | "workspace";

const SECTION_CARD = "min-w-0 space-y-3.5 rounded-xl border bg-background p-4";

export function GlobalSettingsModal() {
  const open = useUiStore((s) => s.globalSettingsOpen);
  const setGlobalSettingsOpen = useUiStore((s) => s.setGlobalSettingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setAddProjectOpen = useUiStore((s) => s.setAddProjectOpen);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const desktopNotifications = useUiStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUiStore((s) => s.setDesktopNotifications);
  const showToast = useUiStore((s) => s.showToast);

  const { data: hub } = useHubStateQuery(open);
  const [section, setSection] = useState<GlobalSection>("general");
  const [outputLanguage, setOutputLanguage] = useState<OutputLanguage>("zh-CN");
  const [saving, setSaving] = useState(false);
  const [refreshingCli, setRefreshingCli] = useState(false);
  const [clearingCooldown, setClearingCooldown] = useState(false);
  const [notifPermission, setNotifPermission] = useState<NotificationPermission | "unsupported">(() =>
    getBrowserNotificationPermission(),
  );

  const savedLanguage: OutputLanguage = hub?.outputLanguage ?? "zh-CN";
  const langDirty = Boolean(hub && outputLanguage !== savedLanguage);

  useEffect(() => {
    if (!open) return;
    setSection("general");
    setNotifPermission(getBrowserNotificationPermission());
  }, [open]);

  useEffect(() => {
    if (hub?.outputLanguage) {
      setOutputLanguage(hub.outputLanguage);
    }
  }, [hub?.outputLanguage, open]);

  const harnesses = hub?.harnesses ?? [];
  const installedCount = harnesses.filter((h) => h.installed).length;
  const totalModels = harnesses.reduce((acc, h) => acc + (h.installed ? h.models.length : 0), 0);

  const handleToggleDesktopNotifications = async (checked: boolean) => {
    if (!checked) {
      setDesktopNotifications(false);
      showToast("已关闭后台桌面提醒", "info");
      return;
    }
    const perm = getBrowserNotificationPermission();
    setNotifPermission(perm);
    if (perm === "unsupported") {
      showToast("当前浏览器不支持系统通知", "warning");
      return;
    }
    if (perm === "denied") {
      showToast("浏览器已拒绝通知权限，请在站点设置中重新允许", "warning");
      return;
    }
    const result = perm === "granted" ? "granted" : await Notification.requestPermission();
    setNotifPermission(result);
    if (result === "granted") {
      setDesktopNotifications(true);
      showToast("已开启后台桌面提醒（切走标签页时通知）", "success");
    } else {
      showToast("未获得系统通知权限", "warning");
    }
  };

  const handleRefreshCli = async () => {
    setRefreshingCli(true);
    try {
      await api.refreshHarnesses();
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("已重新探测本机 CLI 模型", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "探测失败", "error");
    } finally {
      setRefreshingCli(false);
    }
  };

  const handleClearCooldown = async () => {
    setClearingCooldown(true);
    try {
      await api.clearCooldown();
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("已清除所有模型限流冷却", "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : "清除失败", "error");
    } finally {
      setClearingCooldown(false);
    }
  };

  const handleSavePreferences = async () => {
    setSaving(true);
    try {
      await api.updateHubPreferences({ outputLanguage });
      await queryClient.invalidateQueries({ queryKey: qk.hub });
      showToast("全局默认设置已保存", "success");
      setGlobalSettingsOpen(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const groups: SettingsNavGroup<GlobalSection>[] = [
    {
      title: "全局偏好",
      items: [
        {
          id: "general",
          label: "常规与外观",
          description: "管理工作台明暗主题、后台桌面提醒与全局默认输出语言。",
          icon: SlidersHorizontal,
          dirty: langDirty,
        },
        {
          id: "cli",
          label: "CLI 与模型",
          description: "查看并重新探测本机可用的 Coding Agent CLI 与冷却状态。",
          icon: Cpu,
        },
        {
          id: "workspace",
          label: "Hub 与项目",
          description: "查看当前 Workbench Hub 运行状态与已纳管项目快捷入口。",
          icon: FolderGit2,
        },
      ],
    },
  ];

  const sectionAction =
    section === "cli" ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        data-testid="global-refresh-cli-btn"
        loading={refreshingCli}
        onClick={() => void handleRefreshCli()}
      >
        <RefreshCw className="size-3" />
        <span>重新探测 CLI</span>
      </Button>
    ) : section === "workspace" && hub?.hubMode ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        onClick={() => {
          setGlobalSettingsOpen(false);
          setAddProjectOpen(true);
        }}
      >
        <FolderPlus className="size-3" />
        <span>添加项目</span>
      </Button>
    ) : undefined;

  const permissionBadge = () => {
    switch (notifPermission) {
      case "granted":
        return <Badge size="sm" variant="success">已允许</Badge>;
      case "denied":
        return <Badge size="sm" variant="error">已拒绝</Badge>;
      case "unsupported":
        return <Badge size="sm" variant="secondary">不支持</Badge>;
      default:
        return <Badge size="sm" variant="outline">待授权</Badge>;
    }
  };

  return (
    <SettingsDialogLayout
      open={open}
      onOpenChange={setGlobalSettingsOpen}
      testId="global-settings-modal"
      title="全局设置"
      icon={Settings}
      headerBadge={
        <Badge variant="secondary" size="sm" className="font-normal">
          Workbench Hub
        </Badge>
      }
      groups={groups}
      activeSection={section}
      onSelectSection={setSection}
      sectionAction={sectionAction}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => setGlobalSettingsOpen(false)}>
            关闭
          </Button>
          {langDirty && (
            <Button
              type="button"
              data-testid="global-settings-save"
              loading={saving}
              onClick={() => void handleSavePreferences()}
            >
              保存全局偏好
            </Button>
          )}
        </>
      }
    >
      {section === "general" && (
        <div className="space-y-3 text-xs" data-testid="global-pane-general">
          <section className={SECTION_CARD}>
            <div className="space-y-0.5">
              <h4 className="font-semibold text-foreground">界面主题</h4>
              <p className="text-muted-foreground">选择工作台界面的明暗外观，立即生效并保存在当前浏览器。</p>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  { id: "light", label: "浅色模式", desc: "明亮清爽，适合日间使用", icon: Sun },
                  { id: "dark", label: "深色模式", desc: "低眩光护眼，适合夜间编程", icon: Moon },
                ] as Array<{ id: ThemeMode; label: string; desc: string; icon: typeof Sun }>
              ).map((option) => {
                const Icon = option.icon;
                const selected = theme === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    data-testid={`global-theme-${option.id}`}
                    aria-pressed={selected}
                    onClick={() => setTheme(option.id)}
                    className={`flex items-start gap-2.5 rounded-lg border p-3 text-left transition-colors ${
                      selected
                        ? "border-primary bg-primary/5 text-foreground ring-1 ring-primary/30"
                        : "border-border/80 bg-muted/20 text-muted-foreground hover:bg-muted/45 hover:text-foreground"
                    }`}
                  >
                    <Icon className="mt-0.5 size-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">{option.label}</div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">{option.desc}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          <section className={SECTION_CARD}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Bell className="size-3.5 text-muted-foreground" />
                <h4 className="font-semibold text-foreground">后台桌面提醒</h4>
              </div>
              {permissionBadge()}
            </div>
            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={desktopNotifications}
                onCheckedChange={(v) => void handleToggleDesktopNotifications(Boolean(v))}
                className="mt-0.5"
              />
              <span className="leading-relaxed text-foreground/90">
                切走浏览器标签页后，在任务执行完成、失败或需要确认信息时弹出系统桌面通知（点击通知自动跳回对应任务）。
              </span>
            </label>
          </section>

          <section className={SECTION_CARD}>
            <div className="flex items-center gap-2">
              <Globe className="size-3.5 text-muted-foreground" />
              <h4 className="font-semibold text-foreground">全局默认 Agent 输出语言</h4>
            </div>
            <p className="text-muted-foreground">
              未在单个项目内覆写语言时，所有项目的 Agent 对话、规划与审查均默认继承该语言设置。
            </p>
            <div className="max-w-xs space-y-1.5">
              <Label htmlFor="global-output-lang" className="text-xs text-muted-foreground">
                默认语言
              </Label>
              <SimpleSelect
                id="global-output-lang"
                data-testid="global-output-language-select"
                size="sm"
                value={outputLanguage}
                onValueChange={(v) => setOutputLanguage(v as OutputLanguage)}
                options={[
                  { value: "zh-CN", label: "简体中文（默认）" },
                  { value: "en", label: "English" },
                  { value: "auto", label: "跟随用户输入语言" },
                ]}
              />
            </div>
          </section>
        </div>
      )}

      {section === "cli" && (
        <div className="space-y-3 text-xs" data-testid="global-pane-cli">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">已安装 CLI</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {installedCount} / {harnesses.length}
              </div>
            </div>
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">可用模型总数</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">{totalModels}</div>
            </div>
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">限流冷却池</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {hub?.cooldownCount ?? 0}
              </div>
            </div>
          </div>

          <section className={SECTION_CARD}>
            <div className="space-y-0.5">
              <h4 className="font-semibold text-foreground">本机 Coding Agent CLI</h4>
              <p className="text-muted-foreground">
                对话、手动代码审查与交付总结均可在执行时按需选用任意已探测到的模型。
              </p>
            </div>
            <div className="divide-y divide-border/60 rounded-lg border border-border/70">
              {harnesses.length === 0 ? (
                <div className="p-4 text-center text-muted-foreground">正在加载本机 CLI 探测结果…</div>
              ) : (
                harnesses.map((h) => (
                  <div key={h.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-foreground">{h.id}</span>
                        <Badge size="sm" variant={h.installed ? "success" : "secondary"}>
                          {h.installed ? `已安装 · ${h.models.length} 模型` : "未安装"}
                        </Badge>
                      </div>
                      {h.installed && (
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {h.executable || h.defaultModel || "可用"}
                        </div>
                      )}
                    </div>
                    {h.installed && h.defaultModel && (
                      <span className="shrink-0 rounded-md bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                        默认: {h.defaultModel}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>

          <section className={SECTION_CARD}>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 space-y-0.5">
                <h4 className="font-semibold text-foreground">模型限流冷却管理</h4>
                <p className="text-muted-foreground">
                  当某个模型触发上游速率限制时会进入短暂冷却；若已恢复额度，可手动立即解除。
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={(hub?.cooldownCount ?? 0) === 0 || clearingCooldown}
                loading={clearingCooldown}
                onClick={() => void handleClearCooldown()}
              >
                <RotateCcw className="size-3" />
                <span>清除冷却</span>
              </Button>
            </div>
          </section>
        </div>
      )}

      {section === "workspace" && (
        <div className="space-y-3 text-xs" data-testid="global-pane-workspace">
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">运行模式</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground">
                {hub?.hubMode ? "多项目 Hub" : "单项目模式"}
              </div>
            </div>
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">已纳管项目</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {hub?.hubMode ? hub.projects.length : 1}
              </div>
            </div>
            <div className="rounded-xl border bg-background px-3 py-2.5">
              <div className="text-[11px] text-muted-foreground">运行中任务</div>
              <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                {hub?.activeRuns.length ?? 0}
              </div>
            </div>
          </div>

          <section className={SECTION_CARD}>
            <div className="space-y-0.5">
              <h4 className="font-semibold text-foreground">项目快捷配置入口</h4>
              <p className="text-muted-foreground">
                各项目的自动化、Checks 与 Worktree 属于项目级配置，可在左侧项目菜单或下方快捷打开。
              </p>
            </div>
            {hub?.hubMode ? (
              hub.projects.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4 text-center text-muted-foreground">
                  尚未纳管任何项目，点击右上角「添加项目」开始。
                </div>
              ) : (
                <div className="divide-y divide-border/60 rounded-lg border border-border/70">
                  {hub.projects.map((proj) => (
                    <div key={proj.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 font-medium text-foreground">
                          <span className="truncate">{proj.name}</span>
                          {!proj.initialized && <Badge size="sm" variant="outline">未初始化</Badge>}
                        </div>
                        <div className="truncate font-mono text-[11px] text-muted-foreground">{proj.root}</div>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        data-testid={`global-open-project-settings-${proj.id}`}
                        onClick={() => {
                          setGlobalSettingsOpen(false);
                          setSettingsOpen(true, proj.id);
                        }}
                      >
                        项目设置
                      </Button>
                    </div>
                  ))}
                </div>
              )
            ) : (
              <div className="flex items-center justify-between rounded-lg border border-border/70 px-3 py-2.5">
                <span className="text-muted-foreground">当前以单项目模式启动</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setGlobalSettingsOpen(false);
                    setSettingsOpen(true, null);
                  }}
                >
                  打开当前项目设置
                </Button>
              </div>
            )}
          </section>
        </div>
      )}
    </SettingsDialogLayout>
  );
}
