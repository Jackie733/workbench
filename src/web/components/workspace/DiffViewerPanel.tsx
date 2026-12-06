import { memo, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Columns2, FileText, Maximize2, Minimize2, RefreshCw, Search, ShieldCheck } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { t, translateRef } from "../../i18n.ts";
import { queryClient, queryKeys, useDiffQuery } from "../../queries.ts";
import { parseUnifiedDiff, renderDiffLinesHtml } from "../../render.ts";
import { describeEvidenceContext, type DiffViewMode } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

const DIFF_LINE_WINDOW = 600;

const DiffCode = memo(function DiffCode({ lines }: { lines: string[] }) {
  const [expandedAll, setExpandedAll] = useState(false);
  const truncated = !expandedAll && lines.length > DIFF_LINE_WINDOW;
  const visibleLines = useMemo(
    () => (truncated ? lines.slice(0, DIFF_LINE_WINDOW) : lines),
    [lines, truncated],
  );
  const html = useMemo(() => renderDiffLinesHtml(visibleLines), [visibleLines]);
  return (
    <ScrollArea className="diff-code h-auto" overscrollContain>
      <div dangerouslySetInnerHTML={{ __html: html }} />
      {truncated && (
        <div className="flex justify-center p-2">
          <Button type="button" size="xs" variant="outline" onClick={() => setExpandedAll(true)}>
            +{lines.length - DIFF_LINE_WINDOW} lines
          </Button>
        </div>
      )}
    </ScrollArea>
  );
});

export function DiffViewerPanel({
  d,
  inDrawer = false,
  inInspector = false,
  isInspectorWide = false,
  onToggleInspectorWidth,
}: {
  d: RequirementDetail;
  inDrawer?: boolean;
  inInspector?: boolean;
  isInspectorWide?: boolean;
  onToggleInspectorWidth?: () => void;
}) {
  const language = useUiStore((s) => s.language);
  const activeProjectId = useUiStore((s) => s.activeProjectId);
  const storeSelectedDiffFile = useUiStore((s) => (inDrawer ? null : s.selectedDiffFile));
  const storeDiffViewMode = useUiStore((s) => (inDrawer ? null : s.diffViewMode));
  const storeDiffFileQuery = useUiStore((s) => (inDrawer ? "" : s.diffFileQuery));
  const storeSetSelectedDiffFile = useUiStore((s) => s.setSelectedDiffFile);
  const storeSetDiffViewMode = useUiStore((s) => s.setDiffViewMode);
  const storeSetDiffFileQuery = useUiStore((s) => s.setDiffFileQuery);
  const setDrawerOpen = useUiStore((s) => s.setDrawerOpen);
  const setDrawerTab = useUiStore((s) => s.setDrawerTab);
  const setWorkspaceTab = useUiStore((s) => s.setWorkspaceTab);
  const showToastKey = useUiStore((s) => s.showToastKey);

  const [drawerSelectedFile, setDrawerSelectedFile] = useState<string | null>(null);
  const [drawerViewMode, setDrawerViewMode] = useState<DiffViewMode>("split");
  const [drawerFileQuery, setDrawerFileQuery] = useState("");

  const { state: s, validity } = d;
  useEffect(() => {
    if (inDrawer) {
      setDrawerSelectedFile(null);
      setDrawerFileQuery("");
    }
  }, [inDrawer, s.id]);

  const selectedDiffFile = inDrawer ? drawerSelectedFile : storeSelectedDiffFile;
  const setSelectedDiffFile = inDrawer ? setDrawerSelectedFile : storeSetSelectedDiffFile;
  const diffViewMode = inDrawer ? drawerViewMode : storeDiffViewMode;
  const setDiffViewMode = inDrawer ? setDrawerViewMode : storeSetDiffViewMode;
  const diffFileQuery = inDrawer ? drawerFileQuery : storeDiffFileQuery;
  const setDiffFileQuery = inDrawer ? setDrawerFileQuery : storeSetDiffFileQuery;
  const tid = (base: string) => (inDrawer ? `drawer-${base}` : base);

  const isDone = s.stage === "done";
  const { data: diffRes } = useDiffQuery(activeProjectId, s.id, true, false);
  const diffObs = diffRes?.observation ?? diffRes?.changes ?? null;
  const evidenceSummary = describeEvidenceContext(validity, diffRes ?? null, language);

  const rawDiffText = diffObs?.diff ?? "";
  const parsedFiles = useMemo(
    () => (rawDiffText ? parseUnifiedDiff(rawDiffText) : []),
    [rawDiffText],
  );
  const rawDiffHtml = useMemo(
    () => (rawDiffText && parsedFiles.length === 0 ? renderDiffLinesHtml(rawDiffText.split("\n")) : ""),
    [rawDiffText, parsedFiles.length],
  );
  const { totalAdditions, totalDeletions } = useMemo(
    () => ({
      totalAdditions: parsedFiles.reduce((acc, f) => acc + f.additions, 0),
      totalDeletions: parsedFiles.reduce((acc, f) => acc + f.deletions, 0),
    }),
    [parsedFiles],
  );
  const normalizedQuery = diffFileQuery.trim().toLowerCase();
  const visibleFiles = useMemo(
    () => (normalizedQuery ? parsedFiles.filter((f) => f.path.toLowerCase().includes(normalizedQuery)) : parsedFiles),
    [parsedFiles, normalizedQuery],
  );
  const activeDiffFile =
    visibleFiles.find((f) => f.path === selectedDiffFile) ?? visibleFiles[0] ?? null;

  const effectiveMode = inDrawer && diffViewMode === "split" && parsedFiles.length <= 1 ? "unified" : diffViewMode;

  return (
    <>
      <div className={`diff-frame diff-panel-card ${inDrawer ? "in-drawer" : ""}`} data-testid={inDrawer ? "drawer-diff-panel" : "diff-viewer-panel"}>
        <div className="diff-frame-head">
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <h3 className="m-0 text-[13px] font-semibold">{isDone ? t(language, "changes.diffTitleDone") : t(language, "changes.diffTitleLive")}</h3>
            {isDone && (
              <Badge
                size="sm"
                variant={evidenceSummary.tone === "success" ? "success" : "warning"}
                data-testid={tid("diff-context-badge")}
              >
                <Icon
                  icon={evidenceSummary.tone === "success" ? ShieldCheck : AlertTriangle}
                  size={14}
                />{" "}
                {evidenceSummary.title}
              </Badge>
            )}
            {parsedFiles.length > 0 && (
              <Badge size="sm" variant="secondary" className="font-mono tabular-nums" data-testid={tid("diff-stats-badge")}>
                {t(language, "changes.statsSummary", {
                  files: parsedFiles.length,
                  add: totalAdditions,
                  del: totalDeletions,
                })}
              </Badge>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {parsedFiles.length > 0 && (
              <SegmentedControl
                size="sm"
                className="h-7 [&_[data-slot=segmented-control-item]]:h-6 [&_[data-slot=segmented-control-item]]:w-7 [&_[data-slot=segmented-control-item]]:px-0"
                data-testid={tid("diff-view-mode-toggle")}
                render={
                  <RadioGroupPrimitive
                    className="flex items-center"
                    value={effectiveMode}
                    onValueChange={(next) => next && setDiffViewMode(next as DiffViewMode)}
                  />
                }
              >
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="split" />}
                  aria-label={t(language, "changes.viewMode.split")}
                  title={t(language, "changes.viewMode.split")}
                >
                  <Icon icon={Columns2} size={14} />
                </SegmentedControlItem>
                <SegmentedControlItem
                  render={<RadioPrimitive.Root value="unified" />}
                  aria-label={t(language, "changes.viewMode.unified")}
                  title={t(language, "changes.viewMode.unified")}
                >
                  <Icon icon={FileText} size={14} />
                </SegmentedControlItem>
              </SegmentedControl>
            )}
            {inInspector ? (
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                className="text-muted-foreground hover:text-foreground"
                data-testid={tid("dock-diff-to-drawer-btn")}
                aria-label={t(language, isInspectorWide ? "center.inspectorRestoreWidth" : "center.inspectorExpandWide")}
                title={t(language, isInspectorWide ? "center.inspectorRestoreWidth" : "center.inspectorExpandWide")}
                onClick={() => {
                  setDrawerOpen(true);
                  setWorkspaceTab("diff");
                  onToggleInspectorWidth?.();
                }}
              >
                <Icon icon={isInspectorWide ? Minimize2 : Maximize2} size={14} />
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                type="button"
                data-testid={tid("dock-diff-to-drawer-btn")}
                onClick={() => {
                  if (inDrawer) {
                    setWorkspaceTab("diff");
                  } else {
                    setDrawerOpen(true);
                    setDrawerTab("diff");
                  }
                }}
              >
                {inDrawer ? t(language, "changes.openInMain") : t(language, "changes.dockToDrawer")}
              </Button>
            )}
            {!isDone && (
              <Button
                size="icon-sm"
                variant="ghost"
                type="button"
                aria-label={t(language, "changes.refreshDiff")}
                title={t(language, "changes.refreshDiff")}
                data-testid={tid("refresh-diff-btn")}
                onClick={() => {
                  void queryClient.invalidateQueries({ queryKey: queryKeys.diff(activeProjectId, s.id, false) });
                  showToastKey("changes.refreshedDiff");
                }}
              >
                <Icon icon={RefreshCw} size={14} />
              </Button>
            )}
          </div>
        </div>
        {isDone && (
          <div className="muted px-3 py-2 border-b text-xs" data-testid={tid("diff-provenance-meta")}>
            {evidenceSummary.acceptedAtText && (
              <span>{t(language, "spec.evidenceTimeLabel", { time: evidenceSummary.acceptedAtText })} · </span>
            )}
            <span>{evidenceSummary.provenanceText}</span>
            {evidenceSummary.scopeNote && <div>{evidenceSummary.scopeNote}</div>}
          </div>
        )}
        {diffRes?.testTamperingSignals && diffRes.testTamperingSignals.length > 0 && (
          <div className="px-3 py-2 border-b bg-warning/6">
            <Alert variant="warning" className="text-xs" data-testid={tid("test-tampering-alert")}>
              <Icon icon={AlertTriangle} size={14} />
              <AlertTitle>{t(language, "ws.tampering.title")}</AlertTitle>
              <AlertDescription className="text-foreground">
                <div>{t(language, "ws.tampering.desc")}</div>
                <ul className="mt-1 list-disc pl-4 space-y-0.5">
                  {diffRes.testTamperingSignals.map((sig, i) => (
                    <li key={i}>{sig}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          </div>
        )}
        {evidenceSummary.truncationFlags.length > 0 && (
          <div className="px-3 py-2 border-b">
            <Alert variant="warning" className="text-xs" data-testid={tid("diff-truncation-notice")}>
              <Icon icon={AlertTriangle} size={14} />
              <AlertDescription className="text-foreground">
                {evidenceSummary.truncationFlags.join(t(language, "changes.truncJoin"))}
              </AlertDescription>
            </Alert>
          </div>
        )}
        {!diffRes ? (
          <p className="muted p-4 text-[13px] m-0">
            {t(language, "changes.loading")}
          </p>
        ) : diffRes.status === "unavailable" || !diffObs ? (
          <div className="p-3">
            <Alert variant="warning" className="text-xs" data-testid={tid("diff-unavailable-notice")}>
              <Icon icon={AlertTriangle} size={14} />
              <AlertDescription className="text-foreground">
                <strong>{t(language, "changes.unavailable")}</strong>：
                {translateRef(
                  language,
                  diffRes.reasonKey,
                  evidenceSummary.unavailableReason ?? diffRes.reason ?? "",
                  diffRes.reasonParams,
                ) || t(language, "changes.cannotLoad")}
              </AlertDescription>
            </Alert>
          </div>
        ) : !diffObs.isGitRepo ? (
          <p className="muted p-4 text-[13px] m-0">
            {t(language, "changes.notGit")}
          </p>
        ) : diffRes.status === "empty" || diffObs.files.length === 0 ? (
          <p className="muted p-4 text-[13px] m-0">
            {isDone ? t(language, "changes.emptyDone") : t(language, "changes.emptyLive")}
          </p>
        ) : effectiveMode === "unified" ? (
          <ScrollArea className="diff-unified-scroll h-auto" overscrollContain>
          <div className="diff-unified-list" data-testid={tid("diff-unified-list")}>
            {parsedFiles.length > 3 && (
              <div className="p-2 border-b bg-muted/20">
                <InputGroup>
                  <InputGroupAddon>
                    <Icon icon={Search} size={14} />
                  </InputGroupAddon>
                  <InputGroupInput
                    size="sm"
                    data-testid={tid("diff-file-search")}
                    type="search"
                    value={diffFileQuery}
                    placeholder={t(language, "changes.fileSearchPlaceholder")}
                    onChange={(e) => setDiffFileQuery(e.target.value)}
                  />
                </InputGroup>
              </div>
            )}
            {parsedFiles.length === 0 ? (
              rawDiffHtml ? (
                <ScrollArea className="diff-code h-auto" overscrollContain>
                  <div dangerouslySetInnerHTML={{ __html: rawDiffHtml }} />
                </ScrollArea>
              ) : (
                <ScrollArea className="diff-files h-auto" overscrollContain>
                  {diffObs.files.map((f) => (
                    <div key={f.path} className="diff-file-btn" style={{ cursor: "default" }}>
                      <span>{f.path}</span>
                    </div>
                  ))}
                </ScrollArea>
              )
            ) : visibleFiles.length === 0 ? (
              <Alert data-testid={tid("diff-empty-filter")}>
                <AlertDescription className="flex w-full items-center justify-between gap-2 text-muted-foreground">
                  <span>{t(language, "changes.noFilterMatch", { query: diffFileQuery })}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid={tid("diff-clear-filter-btn")}
                    onClick={() => setDiffFileQuery("")}
                  >
                    {t(language, "changes.clearFilter")}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : (
              visibleFiles.map((f, idx) => (
                <div key={`${f.path}-${idx}`} className="diff-unified-file">
                  <div className="diff-unified-head">
                    <span style={{ fontFamily: "var(--mono)", fontSize: 12.5, fontWeight: 600 }}>{f.path}</span>
                    <span className="muted xs">+{f.additions}/-{f.deletions}</span>
                  </div>
                  <DiffCode lines={f.lines} />
                </div>
              ))
            )}
          </div>
          </ScrollArea>
        ) : (
          <div className={`diff-split ${inDrawer ? "in-drawer" : ""}`}>
            <ScrollArea className="diff-files" overscrollContain>
              {parsedFiles.length > 3 && (
                <div className="diff-file-search-wrap p-1 border-b">
                  <InputGroup>
                    <InputGroupAddon>
                      <Icon icon={Search} size={14} />
                    </InputGroupAddon>
                    <InputGroupInput
                      size="sm"
                      data-testid={tid("diff-file-search")}
                      type="search"
                      value={diffFileQuery}
                      placeholder={t(language, "changes.fileSearchPlaceholder")}
                      onChange={(e) => setDiffFileQuery(e.target.value)}
                    />
                  </InputGroup>
                </div>
              )}
              {visibleFiles.length === 0 && parsedFiles.length > 0 ? (
                <div className="muted xs" style={{ padding: "10px" }}>
                  {t(language, "changes.noFilterMatch", { query: diffFileQuery })}
                </div>
              ) : (
                visibleFiles.map((f, idx) => (
                  <button
                    key={`${f.path}-${idx}`}
                    className={`diff-file-btn ${activeDiffFile?.path === f.path ? "active" : ""}`}
                    type="button"
                    onClick={() => setSelectedDiffFile(f.path)}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.path}</span>
                    <span className="muted" style={{ fontSize: 12 }}>
                      +{f.additions}/-{f.deletions}
                    </span>
                  </button>
                ))
              )}
            </ScrollArea>
            {parsedFiles.length > 0 && visibleFiles.length === 0 ? (
              <Alert className="self-start" data-testid={tid("diff-empty-filter")}>
                <AlertDescription className="flex w-full items-center justify-between gap-2 text-muted-foreground">
                  <span>{t(language, "changes.noFilterMatch", { query: diffFileQuery })}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid={tid("diff-clear-filter-btn")}
                    onClick={() => setDiffFileQuery("")}
                  >
                    {t(language, "changes.clearFilter")}
                  </Button>
                </AlertDescription>
              </Alert>
            ) : activeDiffFile ? (
              <DiffCode lines={activeDiffFile.lines} />
            ) : (
              <ScrollArea className="diff-code h-auto" overscrollContain><div dangerouslySetInnerHTML={{ __html: rawDiffHtml }} /></ScrollArea>
            )}
          </div>
        )}
      </div>
    </>
  );
}
