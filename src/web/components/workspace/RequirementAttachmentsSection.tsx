import { useState } from "react";
import { ChevronRight, Lock } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { requirementAttachmentUrl } from "../../api.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { AttachmentGallery } from "../AttachmentGallery.tsx";
import { AttachmentPicker } from "../AttachmentPicker.tsx";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible.tsx";

export function RequirementAttachmentsSection({
  reqId,
  attachments,
  canEditAttachments,
  language,
  busy,
  runLocked,
  addAttachments,
  deleteAttachment,
}: {
  reqId: string;
  attachments: NonNullable<RequirementDetail["state"]["attachments"]>;
  canEditAttachments: boolean;
  language: UiLanguage;
  busy: boolean;
  runLocked: boolean;
  addAttachments: (metas: Array<{ id: string }>) => Promise<void>;
  deleteAttachment: (attId: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(true);

  return (
    <section className="doc-section" data-testid="requirement-attachments-card">
      <Collapsible open={expanded} onOpenChange={setExpanded} className="doc-collapsible">
        <div className="doc-section-head">
          <CollapsibleTrigger className="doc-collapsible-trigger" data-testid="toggle-attachments-section-btn">
            <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
            <h3>{t(language, "spec.attachmentTitle", { count: attachments.length })}</h3>
          </CollapsibleTrigger>
          {!canEditAttachments && (
            <Badge variant="secondary" size="sm">
              <Icon icon={Lock} size={14} /> {t(language, "spec.frozen")}
            </Badge>
          )}
        </div>
        <CollapsiblePanel>
          <div className="doc-collapsible-body">
            <AttachmentGallery
              attachments={attachments}
              urlFor={(attId) => requirementAttachmentUrl(reqId, attId)}
              onDelete={canEditAttachments && !runLocked ? (attId) => void deleteAttachment(attId) : undefined}
              emptyText={
                canEditAttachments ? t(language, "spec.attachmentsEmpty") : t(language, "spec.attachmentsEmptyReadonly")
              }
            />
            {canEditAttachments && (
              <div style={{ marginTop: 10 }}>
                <AttachmentPicker value={[]} onChange={(metas) => void addAttachments(metas)} disabled={busy || runLocked} />
              </div>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  );
}
