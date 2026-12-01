import type { Dispatch, SetStateAction } from "react";
import { Eye, FileEdit, Search } from "lucide-react";
import type { AgentRunRecord } from "../../../core/types.ts";
import { t, type MessageKey, type UiLanguage } from "../../i18n.ts";
import { formatDurationHuman } from "../../state.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { RadioGroupPrimitive, RadioPrimitive } from "../ui/radio-group.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control.tsx";
import type { CommandExecItem, FileActivityItem, RunAnalytics } from "./analytics.ts";

export type FileFilter = "all" | "read" | "write" | "search";
export type CommandFilter = "all" | "edits" | "wb" | "errors";

interface AuditActivityProps {
  language: UiLanguage;
  analytics: RunAnalytics;
  inspectedRun: AgentRunRecord;
  unknown: string;
  fileFilter: FileFilter;
  setFileFilter: Dispatch<SetStateAction<FileFilter>>;
  filteredFiles: FileActivityItem[];
  cmdFilter: CommandFilter;
  setCmdFilter: Dispatch<SetStateAction<CommandFilter>>;
  filteredCommands: CommandExecItem[];
  expandedCmdIds: Record<string, boolean>;
  setExpandedCmdIds: Dispatch<SetStateAction<Record<string, boolean>>>;
}

export function renderAuditActivity({ language, analytics, inspectedRun, unknown, fileFilter, setFileFilter, filteredFiles, cmdFilter, setCmdFilter, filteredCommands, expandedCmdIds, setExpandedCmdIds }: AuditActivityProps) {
  return (
        <div className="audit-activity-pane" data-testid="inspector-pane-activity">
          <div className="audit-activity-grid">
            <div className="audit-activity-card" data-testid="audit-tool-distribution">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <strong style={{ fontSize: 13 }}>{t(language, "audit.toolDistTitle")}</strong>
                <span className="muted xs">{analytics.toolDist.length > 0 ? t(language, "audit.capturedCalls", { count: analytics.toolDist.reduce((a, b) => a + b.count, 0) }) : inspectedRun.toolCallsCount ?? unknown}</span>
              </div>
              {analytics.toolDist.length === 0 ? (
                <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.cmdEmpty")}</div>
              ) : (
                <div className="audit-dist-list">
                  {analytics.toolDist.slice(0, 12).map((item) => {
                    const maxCount = analytics.toolDist[0]?.count ?? 1;
                    const widthPct = Math.max(4, Math.round((item.count / maxCount) * 100));
                    return (
                      <div key={item.name} className="audit-dist-row">
                        <code style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{item.name}</code>
                        <div className="audit-dist-track">
                          <div className="audit-dist-fill" style={{ width: `${widthPct}%` }} />
                        </div>
                        <span className="muted">
                          {item.count}
                          {item.errors > 0 && <span className="danger-text"> ({t(language, "audit.recordedErrors", { count: item.errors })})</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="audit-activity-card" data-testid="audit-file-activity">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13 }}>{t(language, "audit.fileActivityTitle")}</strong>
                <SegmentedControl
                  size="sm"
                  render={
                    <RadioGroupPrimitive
                      className="flex items-center"
                      value={fileFilter}
                      onValueChange={(next) => next && setFileFilter(next as FileFilter)}
                    />
                  }
                >
                  {(["all", "read", "write", "search"] as const).map((f) => (
                    <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                      {t(language, `audit.fileFilter.${f}` as MessageKey)}
                    </SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
              {filteredFiles.length === 0 ? (
                <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.fileEmpty")}</div>
              ) : (
                <ScrollArea className="audit-file-list h-auto" overscrollContain>
                  {filteredFiles.map((f) => (
                    <div key={f.path} className="audit-file-row">
                      <span className="audit-file-path">{f.path}</span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        {f.reads > 0 && (
                          <Badge size="sm" variant="secondary" title="Read">
                            <Icon icon={Eye} size={14} /> {f.reads}
                          </Badge>
                        )}
                        {f.writes > 0 && (
                          <Badge size="sm" variant="info" title="Edit / Write">
                            <Icon icon={FileEdit} size={14} /> {f.writes}
                          </Badge>
                        )}
                        {f.searches > 0 && (
                          <Badge size="sm" variant="secondary" title="Search">
                            <Icon icon={Search} size={14} /> {f.searches}
                          </Badge>
                        )}
                      </span>
                    </div>
                  ))}
                </ScrollArea>
              )}
            </div>
          </div>

          <div className="audit-activity-card" data-testid="audit-command-list">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 13 }}>{t(language, "audit.commandListTitle")}</strong>
              <SegmentedControl
                size="sm"
                render={
                  <RadioGroupPrimitive
                    className="flex items-center"
                    value={cmdFilter}
                    onValueChange={(next) => next && setCmdFilter(next as CommandFilter)}
                  />
                }
              >
                {(["all", "edits", "wb", "errors"] as const).map((f) => (
                  <SegmentedControlItem key={f} render={<RadioPrimitive.Root value={f} />}>
                    {t(language, `audit.cmdFilter.${f}` as MessageKey)}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
            {filteredCommands.length === 0 ? (
              <div className="muted xs" style={{ marginTop: 8 }}>{t(language, "audit.cmdEmpty")}</div>
            ) : (
              <ScrollArea className="audit-cmd-list h-auto" overscrollContain>
                {filteredCommands.map((c) => {
                  const expanded = Boolean(expandedCmdIds[c.id]);
                  return (
                    <div key={c.id} className="audit-cmd-row">
                      <div className="audit-cmd-head">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <span className="muted xs">#{c.step}</span>
                          <Badge size="sm" variant={c.isError ? "error" : c.category === "edit" ? "info" : "secondary"}>
                            {c.toolName}
                          </Badge>
                          {c.isWb && <Badge size="sm" variant="info">wb</Badge>}
                          <code className="xs">{c.summary}</code>
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {c.durationMs !== undefined && <span className="muted xs">{formatDurationHuman(c.durationMs)}</span>}
                          {c.content && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              onClick={() => setExpandedCmdIds((prev) => ({ ...prev, [c.id]: !expanded }))}
                            >
                              {c.linesCount > 0 ? t(language, "console.lines", { count: c.linesCount }) : t(language, "audit.inspectDetails")}
                            </Button>
                          )}
                        </span>
                      </div>
                      {expanded && c.content && (
                        <ScrollArea className="audit-cmd-scroll h-auto" overscrollContain>
                          <pre className="audit-cmd-pre">{c.content}</pre>
                        </ScrollArea>
                      )}
                    </div>
                  );
                })}
              </ScrollArea>
            )}
          </div>
        </div>
  );
}
