import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Paperclip, X } from "lucide-react";
import type { AttachmentMeta } from "../../../core/types.ts";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog.tsx";

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function AttachmentPreview({
  attachments,
  urlFor,
  onRemove,
  compact = false,
}: {
  attachments: AttachmentMeta[];
  urlFor: (attachmentId: string) => string;
  onRemove?: (attachmentId: string) => void;
  /** Composer 草稿中使用小缩略图，聊天流中使用大缩略图。 */
  compact?: boolean;
}) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const images = attachments.filter((meta) => meta.mimeType.startsWith("image/"));
  const files = attachments.filter((meta) => !meta.mimeType.startsWith("image/"));
  const activeIndex = previewId === null ? -1 : images.findIndex((meta) => meta.id === previewId);
  const activeImage = activeIndex >= 0 ? images[activeIndex]! : null;

  useEffect(() => {
    if (!activeImage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (images.length < 2) return;
      const prev = images[(activeIndex - 1 + images.length) % images.length]!;
      const next = images[(activeIndex + 1) % images.length]!;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setPreviewId(prev.id);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setPreviewId(next.id);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeImage, activeIndex, images]);

  if (attachments.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {images.map((meta) => (
        <div key={meta.id} className="relative">
          <button
            type="button"
            data-testid="attachment-image"
            data-attachment-id={meta.id}
            title={`${meta.name} · ${formatSize(meta.size)}`}
            aria-label={`预览图片 ${meta.name}`}
            onClick={() => setPreviewId(meta.id)}
            className="block overflow-hidden rounded-lg border border-border/70 bg-muted transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <img
              src={urlFor(meta.id)}
              alt={meta.name}
              loading="lazy"
              decoding="async"
              className={
                compact
                  ? "size-12 object-cover"
                  : "h-24 w-auto max-w-60 object-cover"
              }
            />
          </button>
          {onRemove && (
            <button
              type="button"
              aria-label={`移除附件 ${meta.name}`}
              title="移除附件"
              onClick={() => onRemove(meta.id)}
              className="absolute -top-1.5 -right-1.5 rounded-full border border-border bg-background p-0.5 text-muted-foreground shadow-sm hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      ))}

      {files.map((meta) =>
        onRemove ? (
          <span
            key={meta.id}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground"
            title={`${meta.name} · ${formatSize(meta.size)}`}
          >
            <Paperclip className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
            <button
              type="button"
              aria-label={`移除附件 ${meta.name}`}
              onClick={() => onRemove(meta.id)}
              className="hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </span>
        ) : (
          <a
            key={meta.id}
            href={urlFor(meta.id)}
            target="_blank"
            rel="noreferrer"
            title={`${meta.name} · ${formatSize(meta.size)}`}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <Paperclip className="size-3" />
            <span className="max-w-[160px] truncate">{meta.name}</span>
          </a>
        ),
      )}

      <Dialog open={activeImage !== null} onOpenChange={(open) => !open && setPreviewId(null)}>
        {activeImage && (
          <DialogPopup
            data-testid="attachment-lightbox"
            className="w-full max-w-[min(1100px,calc(100vw-2rem))] overflow-hidden p-0"
          >
            <DialogHeader className="flex-row items-center justify-between gap-3 border-b py-3 pr-12 pl-4">
              <div className="min-w-0">
                <DialogTitle className="truncate text-sm font-medium">{activeImage.name}</DialogTitle>
                <DialogDescription className="text-[11px]">
                  {formatSize(activeImage.size)}
                  {images.length > 1 ? " · ← / → 切换图片" : ""}
                </DialogDescription>
              </div>
              <a
                href={urlFor(activeImage.id)}
                target="_blank"
                rel="noreferrer"
                title="在新标签页打开原图"
                aria-label="在新标签页打开原图"
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <ExternalLink className="size-3" />
                <span>原图</span>
              </a>
            </DialogHeader>
            <div className="relative flex items-center justify-center bg-black/30 p-2">
              <img
                src={urlFor(activeImage.id)}
                alt={activeImage.name}
                className="max-h-[72vh] w-auto max-w-full object-contain"
              />
              {images.length > 1 && (
                <>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    aria-label="上一张图片"
                    title="上一张图片"
                    onClick={() => setPreviewId(images[(activeIndex - 1 + images.length) % images.length]!.id)}
                    className="absolute top-1/2 left-3 -translate-y-1/2 rounded-full shadow-md"
                  >
                    <ChevronLeft className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    aria-label="下一张图片"
                    title="下一张图片"
                    onClick={() => setPreviewId(images[(activeIndex + 1) % images.length]!.id)}
                    className="absolute top-1/2 right-3 -translate-y-1/2 rounded-full shadow-md"
                  >
                    <ChevronRight className="size-4" />
                  </Button>
                </>
              )}
            </div>
          </DialogPopup>
        )}
      </Dialog>
    </div>
  );
}
