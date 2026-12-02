import type { RequirementDetail } from "../../../core/types.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { renderSimpleLineDiff } from "../../render.ts";
import type { DraftStoreState } from "../../stores/draftStore.ts";
import type { UiStoreState } from "../../stores/uiStore.ts";
import { MarkdownView } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { Textarea } from "../ui/textarea.tsx";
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

  return (
      <section className="doc-section">
        <div className="doc-section-head">
          <h3>
            {t(language, "spec.designTitle", {
              version: s.designVersion > 0 ? t(language, "spec.versionSuffix", { version: activeVer }) : "",
            })}
          </h3>
          <div className="flex gap-1.5 items-center flex-wrap">
            {!editingDesign && !designComparePrev && d.designMarkdown.trim() && bodyExpanded && (
              <Button
                size="xs"
                variant="ghost"
                type="button"
                data-testid="toggle-design-body-btn"
                onClick={onToggleBodyExpanded}
              >
                {t(language, "spec.collapseDesignBody")}
              </Button>
            )}
            {!s.archivedAt && d.designMarkdown.trim() && s.stage !== "cancelled" && !editingDesign && (
              <Button
                size="xs"
                variant="ghost"
                type="button"
                data-testid="spawn-children-btn"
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
                {t(language, "spec.spawnBtn")}
              </Button>
            )}
            {historyVers.length > 1 && (
              <Button
                size="xs"
                variant="ghost"
                type="button"
                data-action="toggle-design-diff"
                onClick={() => void toggleDesignDiff()}
              >
                {designComparePrev
                  ? t(language, "spec.closeCompare")
                  : t(language, "spec.compare", { prev: activeVer - 1, curr: activeVer })}
              </Button>
            )}
            {editingDesign ? (
              <>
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
              </>
            ) : (
              s.stage !== "done" &&
              s.stage !== "cancelled" && (
                <Button
                  size="xs"
                  variant="ghost"
                  type="button"
                  data-testid="start-edit-design-btn"
                  disabled={runLocked}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    startEditDesign(d.designMarkdown);
                  }}
                >
                  {t(language, "spec.editDesign")}
                </Button>
              )
            )}
          </div>
        </div>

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
            <div dangerouslySetInnerHTML={{
              __html: renderSimpleLineDiff(designCompareText.prev, designCompareText.curr),
            }} />
          </ScrollArea>
        ) : d.designMarkdown.trim() ? (
          bodyExpanded ? (
            <MarkdownView
              markdown={d.designMarkdown}
              annotatable={!s.archivedAt}
              docLabel="design.md"
              annotationCounts={annotationCounts}
              onAnnotate={openAnnotate}
            />
          ) : (
            <div className="design-collapsed-box" data-testid="design-body-collapsed">
              <span className="text-[13px] text-muted-foreground">
                {t(language, "spec.designCollapsedHint", { lines: lineCount })}
              </span>
              <Button
                size="xs"
                variant="outline"
                type="button"
                data-testid="toggle-design-body-btn"
                onClick={onToggleBodyExpanded}
              >
                {t(language, "spec.expandDesignBody", { lines: lineCount })}
              </Button>
            </div>
          )
        ) : (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            {t(language, "spec.designEmpty")}
          </p>
        )}
      </section>
  );
}
