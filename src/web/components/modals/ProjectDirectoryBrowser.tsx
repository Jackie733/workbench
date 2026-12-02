import { Folder, GitBranch } from "lucide-react";
import type { BrowseResponse } from "../../api.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

export function ProjectDirectoryBrowser({
  browse,
  language,
  disabled = false,
  onBrowse,
}: {
  browse: BrowseResponse | null;
  language: UiLanguage;
  disabled?: boolean;
  onBrowse: (targetPath: string) => void;
}) {
  return (
    <div className="browse-box" data-testid="fs-browse-list">
      {browse ? (
        <>
          <div className="browse-head">
            <span className="xs muted">{browse.currentPath}</span>
            <div className="flex items-center gap-1.5">
              {browse.isGitRepo ? (
                <Badge variant="success" size="sm">
                  <Icon icon={GitBranch} size={14} /> {t(language, "addProject.gitRepo")}
                </Badge>
              ) : (
                <Badge variant="secondary" size="sm">{t(language, "addProject.plainDir")}</Badge>
              )}
              {browse.workbenchInitialized && (
                <Badge variant="info" size="sm">{t(language, "addProject.initialized")}</Badge>
              )}
              {browse.parentPath && (
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    if (!disabled) onBrowse(browse.parentPath!);
                  }}
                >
                  {t(language, "addProject.parent")}
                </Button>
              )}
            </div>
          </div>
          <ScrollArea className="browse-entries h-auto" viewportProps={{ className: "max-h-[210px]" }} overscrollContain>
            {browse.entries.length === 0 ? (
              <div className="muted xs p-2.5">
                {t(language, "addProject.noSubdirs")}
              </div>
            ) : (
              browse.entries.map((e) => (
                <div
                  key={e.path}
                  className={`browse-entry ${disabled ? "pointer-events-none opacity-60" : ""}`}
                  onClick={() => {
                    if (!disabled) onBrowse(e.path);
                  }}
                >
                  <span className="browse-entry-name">
                    <Icon icon={Folder} size={14} /> {e.name}
                  </span>
                  <span className="flex gap-1.5">
                    {e.isGitRepo && <Badge variant="success" size="sm">git</Badge>}
                    {e.workbenchInitialized && <Badge variant="info" size="sm">wb</Badge>}
                  </span>
                </div>
              ))
            )}
          </ScrollArea>
        </>
      ) : (
        <div className="muted xs p-3">
          {t(language, "addProject.loading")}
        </div>
      )}
    </div>
  );
}
