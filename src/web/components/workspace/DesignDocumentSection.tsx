import { ChevronRight, GitCompareArrows, GitFork, Pencil } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { renderSimpleLineDiff } from "../../render.ts";
import type { DraftStoreState } from "../../stores/draftStore.ts";
import type { UiStoreState } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { MarkdownView } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip.tsx";
import { buildSpawnDrafts } from "./shared.tsx";

type DesignDocumentSectionProps = Pick<
  DraftStoreState,
  "editingDesign" | "designDraftBody" | "startEditDesign" | "cancelEditDesign" | "setDesignDraftBody"
> & Pick<
  UiStoreState,
  "designComparePrev" | "designCompareText" | "setModal" | "setMoreMenuOpen"
> & {
  d: RequirementDetail;
  language: UiLanguage;
  busy: boolean;
  runLocked: boolean;
  activeVer: number;
  lineCount: number;
  bodyExpanded: boolean;
  onToggleBodyExpanded: () => void;
  annotationCounts: Record<string, number>;
  openAnnotate: (anchor: string, initialMessage?: string) => void;
  toggleDesignDiff: () => Promise<void>;
  saveDesign: () => Promise<void>;
};

export function DesignDocumentSection({
  d,
  language,
  busy,
  runLocked,
  activeVer,
  lineCount,
  bodyExpanded,
  onToggleBodyExpanded,
  annotationCounts,
  openAnnotate,
  toggleDesignDiff,
  saveDesign,
  editingDesign,
  designDraftBody,
  startEditDesign,
  cancelEditDesign,
  setDesignDraftBody,
  designComparePrev,
  designCompareText,
  setModal,
  setMoreMenuOpen,
}: DesignDocumentSectionProps) {
  const s = d.state;
  const historyVers = d.designHistoryVersions;
  const hasDesignBody = Boolean(d.designMarkdown.trim());
  const isOpen = editingDesign || designComparePrev || !hasDesignBody || bodyExpanded;
  const canToggle = hasDesignBody && !editingDesign && !designComparePrev;
  const compareLabel = designComparePrev
    ? t(language, "spec.closeCompare")
    : t(language, "spec.compare", { prev: activeVer - 1, curr: activeVer });

  return (
    <section className="doc-section" data-testid="design-doc-section">
      <Collapsible
        open={isOpen}
        onOpenChange={(next) => {
          if (canToggle && next !== bodyExpanded) {
            onToggleBodyExpanded();
          }
        }}
        className="doc-collapsible"
      >
        <div className="doc-section-head">
          <CollapsibleTrigger
            className="doc-collapsible-trigger"
            data-testid="toggle-design-body-btn"
            disabled={!canToggle}
            aria-label={t(
              language,
              bodyExpanded ? "spec.collapseDesignBody" : "spec.expandDesignBody",
              { lines: lineCount },
            )}
          >
            <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
            <h3>
              {t(language, "spec.designTitle", {
                version: s.designVersion > 0 ? t(language, "spec.versionSuffix", { version: activeVer }) : "",
              })}
            </h3>
            {!isOpen && hasDesignBody && (
              <span className="doc-collapsible-meta" data-testid="design-body-collapsed">
                {t(language, "spec.linesCount", { lines: lineCount })}
              </span>
            )}
          </CollapsibleTrigger>

          <div className="doc-section-actions">
            {!s.archivedAt && hasDesignBody && s.stage !== "cancelled" && !editingDesign && (
              <Tooltip>
                <TooltipTrigger
                  render={<span className="inline-flex" tabIndex={runLocked ? 0 : undefined} />}
                >
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    type="button"
                    className="text-muted-foreground hover:text-foreground"
                    data-testid="spawn-children-btn"
                    aria-label={t(language, "spec.spawnBtn")}
                    disabled={runLocked}
                    onClick={() =>
                      setModal({
                        kind: "spawn_children",
                        parentId: s.id,
                        items: buildSpawnDrafts(d),
                        track: "plan_first",
                      })
                    }
                  >
                    <Icon icon={GitFork} size={14} />
                  </Button>
                </TooltipTrigger>
                <TooltipPopup>{t(language, "spec.spawnBtn")}</TooltipPopup>
              </Tooltip>
            )}
            {historyVers.length > 1 && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant={designComparePrev ? "secondary" : "ghost"}
                      type="button"
                      className={designComparePrev ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
                      data-action="toggle-design-diff"
                      aria-label={compareLabel}
                      aria-pressed={designComparePrev}
                      onClick={() => void toggleDesignDiff()}
                    />
                  }
                >
                  <Icon icon={GitCompareArrows} size={14} />
                </TooltipTrigger>
                <TooltipPopup>{compareLabel}</TooltipPopup>
              </Tooltip>
            )}
            {editingDesign ? (
              <div className="flex gap-1.5">
                <Button
                  size="xs"
                  variant="outline"
                  type="button"
                  data-action="add-criterion"
                  onClick={() => cancelEditDesign()}
                >
                  {t(language, "common.cancel")}
                </Button>
                <AsyncButton
                  size="xs"
                  type="button"
                  data-testid="save-design-btn"
                  disabled={busy || runLocked}
                  onAction={saveDesign}
                >
                  {t(language, "spec.saveDesign")}
                </AsyncButton>
              </div>
            ) : (
              s.stage !== "done" &&
              s.stage !== "cancelled" && (
                <Tooltip>
                  <TooltipTrigger
                    render={<span className="inline-flex" tabIndex={runLocked ? 0 : undefined} />}
                  >
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      data-testid="start-edit-design-btn"
                      aria-label={t(language, "spec.editDesign")}
                      disabled={runLocked}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        startEditDesign(d.designMarkdown);
                      }}
                    >
                      <Icon icon={Pencil} size={14} />
                    </Button>
                  </TooltipTrigger>
                  <TooltipPopup>{t(language, "spec.editDesign")}</TooltipPopup>
                </Tooltip>
              )
            )}
          </div>
        </div>

        <CollapsiblePanel>
          <div className="doc-collapsible-body">
            {editingDesign ? (
              <div data-testid="design-editor">
                <Textarea
                  id="design-body-input"
                  data-testid="design-body-input"
                  className="min-h-[220px] font-mono text-[13.5px]"
                  value={designDraftBody}
                  onChange={(e) => setDesignDraftBody(e.target.value)}
                />
              </div>
            ) : designComparePrev && designCompareText ? (
              <ScrollArea className="diff-code h-auto" overscrollContain>
                <div
                  dangerouslySetInnerHTML={{
                    __html: renderSimpleLineDiff(designCompareText.prev, designCompareText.curr),
                  }}
                />
              </ScrollArea>
            ) : hasDesignBody ? (
              <MarkdownView
                markdown={d.designMarkdown}
                annotatable={!s.archivedAt}
                docLabel="design.md"
                annotationCounts={annotationCounts}
                onAnnotate={openAnnotate}
              />
            ) : (
              <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                {t(language, "spec.designEmpty")}
              </p>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
