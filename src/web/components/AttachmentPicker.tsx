import { useEffect, useRef, useState } from "react";
import { ChevronRight, ImagePlus, Loader2, X } from "lucide-react";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_ITEM,
  MAX_ATTACHMENT_TOTAL_BYTES,
  type AttachmentMeta,
} from "../../core/types.ts";
import { api } from "../api.ts";
import { describeClientErrorRef, t, type LocalizedError } from "../i18n.ts";
import {
  ATTACHMENT_ACCEPT_ATTR,
  extractClipboardFiles,
  fallbackAttachmentThumb,
  formatAttachmentSize,
  validateIncomingAttachmentFiles,
} from "../lib/attachments.ts";
import { useUiStore } from "../stores/uiStore.ts";
import { Icon } from "./Icon.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./ui/collapsible.tsx";

export interface AttachmentPickerProps {
  value: AttachmentMeta[];
  onChange: (metas: AttachmentMeta[]) => void;
  disabled?: boolean;
  scope?: "project" | "hub";
}

/** 文件选择 / 拖拽 / 剪贴板截图三合一附件选择器。 */
export function AttachmentPicker({ value, onChange, disabled, scope = "project" }: AttachmentPickerProps) {
  const language = useUiStore((s) => s.language);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<LocalizedError | null>(null);
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const previewsRef = useRef<Record<string, string>>({});

  const totalSize = value.reduce((sum, meta) => sum + meta.size, 0);

  useEffect(
    () => () => {
      for (const url of Object.values(previewsRef.current)) URL.revokeObjectURL(url);
      previewsRef.current = {};
    },
    [],
  );

  const removeLocal = (attId: string) => {
    const url = previewsRef.current[attId];
    if (url) {
      URL.revokeObjectURL(url);
      delete previewsRef.current[attId];
      setPreviews({ ...previewsRef.current });
    }
    onChange(value.filter((m) => m.id !== attId));
  };

  const addFiles = async (incoming: File[]) => {
    const submittedUi = useUiStore.getState();
    const requestProjectId = submittedUi.activeProjectId;
    if (disabled || incoming.length === 0) return;
    setError(null);
    const validation = validateIncomingAttachmentFiles(incoming, value);
    if (validation.error) setError(validation.error);
    const picked = validation.accepted;
    if (picked.length === 0) return;
    setUploading(true);
    try {
      const res = await api.uploadAttachments(picked, scope, requestProjectId);
      if (useUiStore.getState().activeProjectId !== requestProjectId || useUiStore.getState().modalInstanceId !== submittedUi.modalInstanceId) return;
      const next = [...value, ...res.attachments];
      const nextTotal = next.reduce((sum, meta) => sum + meta.size, 0);
      if (nextTotal > MAX_ATTACHMENT_TOTAL_BYTES) {
        setError({ key: "attachment.totalExceeded", text: "" });
        return;
      }
      for (let i = 0; i < res.attachments.length; i += 1) {
        const meta = res.attachments[i]!;
        const file = picked[i];
        if (file && meta.mimeType.startsWith("image/")) {
          previewsRef.current[meta.id] = URL.createObjectURL(file);
        }
      }
      setPreviews({ ...previewsRef.current });
      onChange(next);
    } catch (err) {
      setError(describeClientErrorRef(err));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const files = extractClipboardFiles(event.clipboardData, useUiStore.getState().language);
    if (files.length > 0) {
      event.preventDefault();
      void addFiles(files);
    }
  };

  return (
    <div className="attachment-picker" data-testid="attachment-picker">
      <div
        className={`attachment-dropzone${dragOver ? " drag-over" : ""}${disabled ? " disabled" : ""}`}
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={t(language, "attachment.addAria")}
        onPaste={handlePaste}
        onClick={() => {
          if (!disabled && !uploading) inputRef.current?.click();
        }}
        onKeyDown={(event) => {
          if ((event.key === "Enter" || event.key === " ") && !disabled && !uploading) {
            event.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(event) => {
          if (disabled) return;
          event.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          if (disabled) return;
          event.preventDefault();
          setDragOver(false);
          void addFiles(Array.from(event.dataTransfer.files ?? []));
        }}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          data-testid="attachment-input"
          accept={ATTACHMENT_ACCEPT_ATTR}
          onChange={(event) => void addFiles(Array.from(event.target.files ?? []))}
        />
        {uploading ? (
          <span className="xs muted" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Icon icon={Loader2} size={14} className="spin" /> {t(language, "attachment.uploading")}
          </span>
        ) : (
          <span className="attachment-dropzone-hint">
            <span>{t(language, "attachment.hint")}</span>
            <span className="xs muted">
              {t(language, "attachment.limits", {
                size: formatAttachmentSize(MAX_ATTACHMENT_BYTES),
                count: MAX_ATTACHMENTS_PER_ITEM,
                total: formatAttachmentSize(MAX_ATTACHMENT_TOTAL_BYTES),
              })}
            </span>
          </span>
        )}
      </div>
      <Collapsible className="mt-1.5 text-xs text-muted-foreground">
        <CollapsibleTrigger className="doc-detail-trigger">
          <Icon icon={ChevronRight} size={14} className="doc-collapsible-chevron" />
          <span>{t(language, "attachment.formats")}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <p className="mt-1">{t(language, "attachment.hintDetail")}</p>
        </CollapsiblePanel>
      </Collapsible>

      {error && (
        <Alert variant="error" className="mt-1.5 text-xs" data-testid="attachment-error">
          <AlertDescription className="text-foreground">
            {error.key ? t(language, error.key, error.params) : error.text}
          </AlertDescription>
        </Alert>
      )}

      {value.length > 0 && (
        <div className="attachment-pending" data-testid="attachment-pending-list">
          {value.map((meta) => (
            <div className="attachment-pending-item" key={meta.id}>
              {meta.mimeType.startsWith("image/") ? (
                <img
                  className="attachment-thumb"
                  src={previews[meta.id] ?? fallbackAttachmentThumb(meta)}
                  alt={meta.name}
                  data-testid="attachment-thumb"
                />
              ) : (
                <span className="attachment-file-icon">
                  <Icon icon={ImagePlus} size={16} />
                </span>
              )}
              <span className="attachment-name" title={meta.name}>
                {meta.name}
              </span>
              <span className="xs muted">{formatAttachmentSize(meta.size)}</span>
              <Button
                size="icon-xs"
                type="button"
                variant="ghost"
                aria-label={t(language, "attachment.removeAria", { name: meta.name })}
                data-testid="attachment-remove"
                onClick={() => removeLocal(meta.id)}
              >
                <Icon icon={X} size={14} />
              </Button>
            </div>
          ))}
          <div className="xs muted">
            {t(language, "attachment.selected", { count: value.length, size: formatAttachmentSize(totalSize) })}
          </div>
        </div>
      )}
    </div>
  );
}
