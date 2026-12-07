import React, { useMemo, useRef, useState } from "react";
import { ChevronsUpDown, Gauge, Zap } from "lucide-react";
import type { AgentAction, RequirementTier } from "../../../core/types.ts";
import type { ReasoningEffort } from "../../../hub/types.ts";
import { t } from "../../i18n.ts";
import { resolveEffectiveRouting, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import {
  activeRunnerChoice,
  collectModelOptions,
  effortLabel,
  getModelEffortCapability,
  routedTargetForAction,
} from "../../state.ts";
import { resolveRunnerOverride, useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { cn } from "../../lib/utils.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "./badge.tsx";
import { Button } from "./button.tsx";
import { ModelPickerMenu, type ModelPickerShortcut } from "./ModelPickerMenu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover.tsx";
import { SimpleSelect } from "./select.tsx";

export function ModelRunnerBar({
  stageAction,
  testId,
  tier = "standard",
  compact = false,
  popoverSide,
  popoverAlign,
  onChangeTier,
  tierDisabled = false,
}: {
  stageAction: AgentAction;
  testId: string;
  tier?: RequirementTier;
  compact?: boolean;
  popoverSide?: "top" | "bottom";
  popoverAlign?: "start" | "center" | "end";
  onChangeTier?: (nextTier: RequirementTier) => Promise<void> | void;
  tierDisabled?: boolean;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const { data: project } = useProjectQuery(activeProjectId ?? hub?.activeProjectId ?? null);
  const harnesses = hub?.harnesses ?? [];
  const routing = resolveEffectiveRouting(project);

  const runnerOverrides = useDraftStore((s) => s.runnerOverrides);
  const override = resolveRunnerOverride(runnerOverrides, stageAction);
  const selectedRunnerKey = override?.key ?? "";
  const selectedEffort = override?.effort ?? "";
  const setSelectedRunnerKey = useDraftStore((s) => s.setSelectedRunnerKey);
  const setSelectedEffort = useDraftStore((s) => s.setSelectedEffort);

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const modelOptions = useMemo(() => collectModelOptions(harnesses), [harnesses]);
  const choice = activeRunnerChoice(selectedRunnerKey, routing, stageAction, selectedEffort, tier);
  const routedKey = choice.harness && choice.model ? `${choice.harness}::${choice.model}` : "";
  const hasRoutedOption = Boolean(routedKey && modelOptions.some((o) => o.key === routedKey));
  const selectedKey = selectedRunnerKey || routedKey;

  const effortCap = useMemo(
    () => getModelEffortCapability(harnesses, choice.harness, choice.model),
    [harnesses, choice.harness, choice.model],
  );
  const efforts = effortCap.efforts;
  const lockedEffort = effortCap.defaultEffort ?? efforts[0];
  const effectiveDefaultEffort = choice.effort ?? effortCap.defaultEffort;
  const effortValue =
    selectedEffort && efforts.includes(selectedEffort) ? selectedEffort : "";

  const standardTarget = routedTargetForAction(routing, stageAction, "standard");
  const sotaTarget = routedTargetForAction(routing, stageAction, "sota");
  const showTierShortcuts = Boolean(onChangeTier && stageAction !== "review");

  const shortcuts = useMemo<ModelPickerShortcut[]>(() => {
    if (showTierShortcuts && onChangeTier) {
      const formatTarget = (target: typeof standardTarget) =>
        target?.harness ? ` (${target.harness}/${target.model})` : "";
      const list: ModelPickerShortcut[] = [
        {
          key: tier === "standard" ? "default" : "tier-standard",
          value: `__auto__ 默认路由 标准主程 standard default routing ${standardTarget?.harness ?? ""} ${standardTarget?.model ?? ""}`,
          content: (
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <span>{t(language, "tier.standard")}</span>
              <span className="truncate font-mono text-muted-foreground font-normal">
                {formatTarget(standardTarget)}
              </span>
            </span>
          ),
          selected: selectedRunnerKey === "" && tier === "standard",
          onSelect: () => {
            if (selectedRunnerKey !== "") {
              setSelectedRunnerKey("", stageAction);
            }
            if (tier !== "standard" && !tierDisabled) {
              void onChangeTier("standard");
            }
            setOpen(false);
          },
        },
        {
          key: tier === "sota" ? "default" : "tier-sota",
          value: `__auto__ sota 最强主程 escalate default routing ${sotaTarget?.harness ?? ""} ${sotaTarget?.model ?? ""}`,
          content: (
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Icon icon={Zap} size={14} className="shrink-0 text-amber-500" />
              <span>{t(language, "tier.sota")}</span>
              <span className="truncate font-mono text-muted-foreground font-normal">
                {formatTarget(sotaTarget)}
              </span>
            </span>
          ),
          selected: selectedRunnerKey === "" && tier === "sota",
          onSelect: () => {
            if (selectedRunnerKey !== "") {
              setSelectedRunnerKey("", stageAction);
            }
            if (tier !== "sota" && !tierDisabled) {
              void onChangeTier("sota");
            }
            setOpen(false);
          },
        },
      ];
      return list;
    }
    return [
      {
        key: "default",
        value: "__auto__ 默认路由 自动路由 auto routing default",
        content: `${t(language, "runner.defaultRoute")}${
          choice.harness ? ` (${choice.harness}/${choice.model ?? ""})` : ""
        }`,
        selected: selectedRunnerKey === "",
        onSelect: () => {
          if (selectedRunnerKey !== "") {
            setSelectedRunnerKey("", stageAction);
          }
          setOpen(false);
        },
      },
    ];
  }, [
    language,
    choice.harness,
    choice.model,
    selectedRunnerKey,
    setSelectedRunnerKey,
    stageAction,
    showTierShortcuts,
    onChangeTier,
    tier,
    tierDisabled,
    standardTarget,
    sotaTarget,
  ]);

  const defaultPrefix =
    tier === "sota" && stageAction !== "review"
      ? "SOTA"
      : t(language, "runner.default");
  const currentDisplay = selectedRunnerKey
    ? `${choice.harness}/${choice.model}`
    : choice.harness
      ? `${defaultPrefix} (${choice.harness}/${choice.model ?? ""})`
      : t(language, "runner.defaultRoute");

  const compactDisplay = selectedRunnerKey
    ? (choice.model ?? choice.harness)
    : choice.model
      ? `${defaultPrefix} · ${choice.model}`
      : t(language, "runner.defaultRoute");

  const resolvedSide = popoverSide ?? (compact ? "top" : "bottom");
  const resolvedAlign = popoverAlign ?? (compact ? "start" : "end");
  // 与思考强度控件共用同一套图标尺寸，保证紧凑/标准两种密度下四枚图标一致。
  const iconSizeClass = compact ? "size-3.5" : "size-4";

  return (
    <div className={cn("inline-flex items-center", compact ? "flex-nowrap gap-0.5 min-w-0 shrink" : "flex-wrap gap-1.5")}>
      {/* Keep native select synced & accessible for E2E test selectors */}
      <select
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        data-field="runner-select"
        data-testid={testId}
        value={selectedKey}
        onChange={(e) => {
          setSelectedRunnerKey(e.target.value, stageAction);
        }}
      >
        <option value="">
          {t(language, "runner.defaultRoute")}
          {choice.harness ? ` (${choice.harness}/${choice.model ?? ""})` : ""}
        </option>
        {modelOptions.map((o) => (
          <option key={o.key} value={o.key}>
            {o.label}
          </option>
        ))}
        {routedKey && !hasRoutedOption && (
          <option value={routedKey}>{`${choice.harness}/${choice.model}`}</option>
        )}
      </select>

      <Popover open={open} onOpenChange={setOpen}>
        {/*
         * 引用稳定：锚点放在独立的 span 上，交互按钮只承载触发与焦点。
         * 这样按钮在无关重新渲染或局部替换时不会反复触发位置重算循环。
         */}
        <span ref={anchorRef} className="inline-flex min-w-0 max-w-full" data-testid={`${testId}-anchor`}>
          <PopoverTrigger
            render={
              <Button
                ref={triggerRef}
                type="button"
                variant={compact ? "ghost" : "outline"}
                size={compact ? "xs" : "sm"}
                className={cn(
                  "model-runner-trigger min-w-0 shrink justify-start",
                  compact
                    ? "h-7 max-w-[164px] rounded-lg px-2 text-muted-foreground hover:text-foreground sm:h-7"
                    : "max-w-[235px]",
                )}
                data-testid={`${testId}-trigger`}
                title={t(language, "runner.current", { model: currentDisplay })}
              >
                <span className="truncate min-w-0 font-mono text-xs">
                  {compact ? compactDisplay : currentDisplay}
                </span>
                <Icon icon={ChevronsUpDown} size={14} className={cn("shrink-0 opacity-60", iconSizeClass)} />
              </Button>
            }
          />
        </span>
        <PopoverPopup
          align={resolvedAlign}
          anchor={anchorRef}
          className="w-[340px] rounded-xl p-0 overflow-hidden"
          finalFocus={triggerRef}
          positionerClassName="z-[80]"
          side={resolvedSide}
          sideOffset={6}
          viewportClassName="p-0"
        >
          <ModelPickerMenu
            options={modelOptions}
            selectedKey={selectedKey}
            shortcuts={shortcuts}
            testIdPrefix={testId}
            onSelect={(option) => {
              if (option.key !== selectedRunnerKey) {
                setSelectedRunnerKey(option.key, stageAction);
              }
              setOpen(false);
            }}
          />
        </PopoverPopup>
      </Popover>

      {/* Reasoning Effort selector: 3-state adaptive (configurable / locked / unsupported) */}
      {effortCap.mode === "configurable" && (
        <div className={cn("inline-flex items-center", compact && "shrink-0")} data-testid={`${testId}-effort-group`}>
          <SimpleSelect
            leadingIcon={<Icon icon={Gauge} size={14} className={cn("shrink-0 opacity-70", iconSizeClass)} />}
            className={cn(
              "w-auto font-mono",
              compact
                ? "h-7 min-h-7 min-w-[66px] rounded-lg border-transparent bg-transparent px-1.5 text-xs text-muted-foreground shadow-none before:hidden hover:bg-accent hover:text-foreground dark:bg-transparent sm:text-xs"
                : "min-w-[96px] text-xs sm:text-xs",
            )}
            data-field="effort-select"
            data-testid={`${testId}-effort`}
            iconClassName={cn("-me-1 opacity-60", iconSizeClass)}
            options={[
              {
                value: "",
                label: `${t(language, "runner.effortDefault")}${effectiveDefaultEffort && !effortValue ? ` (${effectiveDefaultEffort})` : ""}`,
              },
              ...efforts.map((eff) => ({
                value: eff,
                label: effortLabel(language, eff),
              })),
            ]}
            size="sm"
            title={t(language, "runner.effortTitle")}
            value={effortValue}
            onValueChange={(next) => setSelectedEffort(next as ReasoningEffort | "", stageAction)}
          />
        </div>
      )}
      {effortCap.mode === "locked" && (
        <Badge
          variant="outline"
          className={cn(
            // Badge 默认变体带有 rounded-sm / sm:h-4.5 / sm:text-xs，必须显式覆盖，
            // 否则桌面端会缩回 18px 并与模型选择按钮错位。
            "gap-1 rounded-lg font-mono text-muted-foreground",
            compact
              ? "h-7 px-2 text-xs sm:h-7"
              : "h-8 px-2 text-xs sm:h-7",
          )}
          data-testid={`${testId}-effort-locked`}
          title={t(language, "runner.effortLockedTitle")}
        >
          <Icon icon={Gauge} size={14} className={cn("shrink-0", iconSizeClass)} />
          <span>
            {t(language, "runner.effortLockedLabel", {
              effort: lockedEffort
                ? effortLabel(language, lockedEffort)
                : t(language, "runner.effortBuiltin"),
            })}
          </span>
        </Badge>
      )}
    </div>
  );
}