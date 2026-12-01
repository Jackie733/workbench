import { Lock } from "lucide-react";
import type { RequirementDetail } from "../../../core/types.ts";
import { requirementAttachmentUrl } from "../../api.ts";
import { t, type UiLanguage } from "../../i18n.ts";
import { AttachmentGallery } from "../AttachmentGallery.tsx";
import { AttachmentPicker } from "../AttachmentPicker.tsx";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";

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
  return (
      <section className="doc-section" data-testid="requirement-attachments-card">
        <div className="doc-section-head">
          <h3>{t(language, "spec.attachmentTitle", { count: attachments.length })}</h3>
          {!canEditAttachments && (
            <Badge variant="secondary" size="sm">
              <Icon icon={Lock} size={14} /> {t(language, "spec.frozen")}
            </Badge>
          )}
        </div>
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
      </section>
  );
}
