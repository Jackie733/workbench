import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Star } from "lucide-react";
import {
  filterRunnerModelOptions,
  matchesModelQuery,
  runnerModelSearchText,
  splitFavoriteRunnerModelOptions,
  type RunnerModelOption,
} from "../../lib/models.ts";
import { cn } from "../../lib/utils.ts";
import { useModelFavoritesStore } from "../../stores/modelFavoritesStore.ts";
import { Badge } from "./badge.tsx";
import {
  Command,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command.tsx";

export interface ModelPickerShortcut {
  key: string;
  value: string;
  content: ReactNode;
  selected: boolean;
  onSelect: () => void;
}

function tierTone(tier: string): string {
  if (tier === "sota") return "bg-blue-500/10 text-blue-600 dark:text-blue-400";
  if (tier === "fast") return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
  if (tier === "review") return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
  return "bg-zinc-500/10 text-zinc-500 dark:text-zinc-400";
}

function ModelPickerRow({
  option,
  selected,
  favorite,
  showHarness,
  testIdPrefix,
  onSelect,
  onToggleFavorite,
}: {
  option: RunnerModelOption;
  selected: boolean;
  favorite: boolean;
  showHarness: boolean;
  testIdPrefix: string;
  onSelect: () => void;
  onToggleFavorite: () => void;
}) {
  const favoriteLabel = favorite
    ? `取消收藏 ${option.harnessLabel} · ${option.modelId}`
    : `收藏 ${option.harnessLabel} · ${option.modelId}`;
  const secondary =
    option.displayLabel !== option.modelId ? option.displayLabel : showHarness ? option.harnessLabel : "";

  return (
    <div className="flex items-center gap-1" data-testid={`${testIdPrefix}-row-${option.key}`}>
      <CommandItem
        value={runnerModelSearchText(option)}
        onClick={onSelect}
        data-testid={`${testIdPrefix}-option-${option.key}`}
        className={cn(
          "min-w-0 flex-1 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer data-highlighted:bg-[var(--accent-soft)] data-highlighted:text-foreground",
          selected && "font-semibold text-[var(--accent)]",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-xs">
            {showHarness ? `${option.harnessId} · ${option.modelId}` : option.modelId}
          </div>
          {secondary && (
            <div className="truncate text-[11px] text-muted-foreground">
              {showHarness && option.displayLabel !== option.modelId
                ? `${option.harnessLabel} · ${secondary}`
                : secondary}
            </div>
          )}
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {option.preserved && <Badge size="sm" variant="warning">已保留</Badge>}
          {option.unverified && <Badge size="sm" variant="secondary">未验证</Badge>}
          <span className={cn("rounded px-1.5 py-0.5 text-[10px] uppercase", tierTone(option.tier))}>
            {option.tier}
          </span>
          {selected && <Check className="size-3.5" />}
        </span>
      </CommandItem>
      <button
        type="button"
        data-testid={`${testIdPrefix}-fav-${option.key}`}
        data-model-favorite={option.key}
        aria-label={favoriteLabel}
        aria-pressed={favorite}
        title={favoriteLabel}
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--accent-soft)] hover:text-[var(--accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          favorite && "text-amber-500 dark:text-amber-400",
        )}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggleFavorite();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          onToggleFavorite();
        }}
      >
        <Star className={cn("size-3.5", favorite && "fill-current")} />
      </button>
    </div>
  );
}

export function ModelPickerMenu({
  options,
  selectedKey,
  onSelect,
  shortcuts = [],
  testIdPrefix,
  emptyText = "未找到匹配的模型",
}: {
  options: RunnerModelOption[];
  selectedKey: string;
  onSelect: (option: RunnerModelOption) => void;
  shortcuts?: ModelPickerShortcut[];
  testIdPrefix: string;
  emptyText?: string;
}) {
  const favorites = useModelFavoritesStore((state) => state.favorites);
  const toggleFavorite = useModelFavoritesStore((state) => state.toggleFavorite);
  const [query, setQuery] = useState("");
  const [pendingFocusKey, setPendingFocusKey] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!pendingFocusKey) return;
    const root = rootRef.current;
    const target = root
      ? Array.from(root.querySelectorAll<HTMLButtonElement>("[data-model-favorite]")).find(
          (button) => button.dataset.modelFavorite === pendingFocusKey,
        )
      : undefined;
    target?.focus();
    setPendingFocusKey(null);
  }, [pendingFocusKey, favorites]);

  const toggleAndKeepFocus = (key: string) => {
    toggleFavorite(key);
    setPendingFocusKey(key);
  };

  const visibleShortcuts = useMemo(
    () => shortcuts.filter((shortcut) => matchesModelQuery(shortcut.value, query)),
    [shortcuts, query],
  );
  const visibleOptions = useMemo(() => filterRunnerModelOptions(options, query), [options, query]);
  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const sections = useMemo(
    () => splitFavoriteRunnerModelOptions(visibleOptions, favoriteSet),
    [visibleOptions, favoriteSet],
  );
  const empty = visibleShortcuts.length === 0 && visibleOptions.length === 0;

  return (
    <div ref={rootRef} className="flex max-h-[360px] flex-col">
      <Command
        filter={null}
        value={query}
        onValueChange={(nextValue, eventDetails) => {
          if (eventDetails?.reason === "item-press") return;
          setQuery(nextValue);
        }}
      >
        <CommandInput
          data-testid={`${testIdPrefix}-search`}
          wrapperClassName="border-b border-border px-2 py-1"
          placeholder="搜索模型、CLI 或 Provider..."
          className="text-[12.5px]"
        />
        <CommandList className="p-1.5" viewportProps={{ className: "max-h-[310px]" }}>
          {empty && (
            <div data-testid={`${testIdPrefix}-empty`} className="py-6 text-center text-xs text-muted-foreground">
              {emptyText}
            </div>
          )}
          {visibleShortcuts.length > 0 && (
            <CommandGroup data-testid={`${testIdPrefix}-shortcuts`}>
              <CommandGroupLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                快捷路由
              </CommandGroupLabel>
              {visibleShortcuts.map((shortcut) => (
                <CommandItem
                  key={shortcut.key}
                  value={shortcut.value}
                  onClick={() => shortcut.onSelect()}
                  data-testid={`${testIdPrefix}-shortcut-${shortcut.key}`}
                  className={cn(
                    "flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs data-highlighted:bg-[var(--accent-soft)] data-highlighted:text-foreground",
                    shortcut.selected && "font-semibold text-[var(--accent)]",
                  )}
                >
                  <span className="flex items-center gap-1.5">{shortcut.content}</span>
                  {shortcut.selected && <Check className="size-3.5" />}
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {sections.favorites.length > 0 && (
            <CommandGroup data-testid={`${testIdPrefix}-favorites`}>
              <CommandGroupLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                已收藏
              </CommandGroupLabel>
              {sections.favorites.map((option) => (
                <ModelPickerRow
                  key={option.key}
                  option={option}
                  selected={selectedKey === option.key}
                  favorite
                  showHarness
                  testIdPrefix={testIdPrefix}
                  onSelect={() => onSelect(option)}
                  onToggleFavorite={() => toggleAndKeepFocus(option.key)}
                />
              ))}
            </CommandGroup>
          )}
          {sections.groups.map((group) => (
            <CommandGroup key={group.key} data-testid={`${testIdPrefix}-group-${group.key}`}>
              <CommandGroupLabel className="px-2 pt-1.5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {group.label}
              </CommandGroupLabel>
              {group.items.map((option) => (
                <ModelPickerRow
                  key={option.key}
                  option={option}
                  selected={selectedKey === option.key}
                  favorite={favoriteSet.has(option.key)}
                  showHarness={false}
                  testIdPrefix={testIdPrefix}
                  onSelect={() => onSelect(option)}
                  onToggleFavorite={() => toggleAndKeepFocus(option.key)}
                />
              ))}
            </CommandGroup>
          ))}
        </CommandList>
      </Command>
    </div>
  );
}
