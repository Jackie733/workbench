import { useMemo, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { t } from "../../i18n.ts";
import { cn } from "../../lib/utils.ts";
import { resolveEffectiveRouting, useHubStateQuery, useProjectQuery } from "../../queries.ts";
import { activeRunnerChoice, collectModelOptions } from "../../state.ts";
import { resolveRunnerOverride, useDraftStore } from "../../stores/draftStore.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { AsyncButton } from "./async-button.tsx";
import { Button } from "./button.tsx";
import { ModelPickerMenu, type ModelPickerShortcut } from "./ModelPickerMenu.tsx";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover.tsx";

/**
 * 异构审查独立操作按钮（Split Button）：
 * - 左侧主按钮始终直接展示「即将运行的审查模型」短名，彻底消除“和 Composer 所选模型不一致”的困惑；
 * - 右侧下拉箭头可原地切换本次审查所使用的 Reviewer 模型，与主程模型严格隔离。
 */
export function ReviewActionButton({
  label,
  testId,
  variant = "outline",
  size = "sm",
  disabled = false,
  onAction,
}: {
  label: string;
  testId: string;
  variant?: "default" | "outline";
  size?: "xs" | "sm";
  disabled?: boolean;
  onAction: () => Promise<unknown> | void;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const { data: hub } = useHubStateQuery();
  const { data: project } = useProjectQuery(activeProjectId ?? hub?.activeProjectId ?? null);
  const harnesses = hub?.harnesses ?? [];
  const routing = resolveEffectiveRouting(project);

  const runnerOverrides = useDraftStore((s) => s.runnerOverrides);
  const override = resolveRunnerOverride(runnerOverrides, "review");
  const selectedRunnerKey = override?.key ?? "";
  const setSelectedRunnerKey = useDraftStore((s) => s.setSelectedRunnerKey);

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const modelOptions = useMemo(() => collectModelOptions(harnesses), [harnesses]);
  const choice = activeRunnerChoice(selectedRunnerKey, routing, "review", override?.effort ?? "");
  const routedKey = choice.harness && choice.model ? `${choice.harness}::${choice.model}` : "";
  const selectedKey = selectedRunnerKey || routedKey;

  const modelShort = choice.model ?? choice.harness ?? "";
  const modelFull = choice.harness && choice.model ? `${choice.harness}/${choice.model}` : modelShort;
  const fullTooltip = modelFull ? `${label} · ${modelFull}` : label;

  const shortcuts = useMemo<ModelPickerShortcut[]>(() => {
    return [
      {
        key: "default",
        value: `__auto__ 默认审查路由 reviewer default ${choice.harness ?? ""} ${choice.model ?? ""}`,
        content: `${t(language, "runner.defaultReviewerRoute")}${
          choice.harness ? ` (${choice.harness}/${choice.model ?? ""})` : ""
        }`,
        selected: selectedRunnerKey === "",
        onSelect: () => {
          if (selectedRunnerKey !== "") {
            setSelectedRunnerKey("", "review");
          }
          setOpen(false);
        },
      },
    ];
  }, [language, choice.harness, choice.model, selectedRunnerKey, setSelectedRunnerKey]);

  const pickerDisabled = disabled || modelOptions.length === 0;

  return (
    <span
      ref={anchorRef}
      className={cn(
        "review-split-btn inline-flex items-stretch shrink-0",
        variant === "default" ? "is-primary" : "is-outline",
      )}
      data-testid={`${testId}-group`}
    >
      <AsyncButton
        size={size}
        variant={variant}
        type="button"
        className="rounded-r-none border-r-0 gap-1.5"
        data-testid={testId}
        disabled={disabled}
        title={fullTooltip}
        aria-label={fullTooltip}
        onAction={onAction}
      >
        <Icon icon={Search} size={14} />
        <span className="truncate">{label}</span>
        {modelShort && (
          <span
            className={cn(
              "review-split-model font-mono text-xs truncate max-w-[116px]",
              variant === "default" ? "opacity-80" : "text-muted-foreground",
            )}
            data-testid={`${testId}-model`}
          >
            {modelShort}
          </span>
        )}
      </AsyncButton>

      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              ref={triggerRef}
              size={size === "xs" ? "icon-xs" : "icon-sm"}
              variant={variant}
              type="button"
              className="rounded-l-none px-1.5"
              data-testid={`${testId}-picker-trigger`}
              disabled={pickerDisabled}
              aria-label={t(language, "runner.switchReviewerAria")}
              title={t(language, "runner.switchReviewerTitle", { model: modelFull || t(language, "runner.defaultRoute") })}
            >
              <Icon icon={ChevronDown} size={14} />
            </Button>
          }
        />
        <PopoverPopup
          align="end"
          anchor={anchorRef}
          className="w-[340px] rounded-xl p-0 overflow-hidden"
          finalFocus={triggerRef}
          positionerClassName="z-[80]"
          side="top"
          sideOffset={6}
          viewportClassName="p-0"
        >
          <ModelPickerMenu
            options={modelOptions}
            selectedKey={selectedKey}
            shortcuts={shortcuts}
            testIdPrefix={`${testId}-picker`}
            onSelect={(option) => {
              if (option.key !== selectedRunnerKey) {
                setSelectedRunnerKey(option.key, "review");
              }
              setOpen(false);
            }}
          />
        </PopoverPopup>
      </Popover>
    </span>
  );
}
