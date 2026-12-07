import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog as DialogPrimitive, type DialogRootActions } from "@base-ui/react/dialog";
import { ChevronLeft, ChevronRight, RefreshCcw, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from "lucide-react";
import type { ScreenshotBatch } from "../../../core/types.ts";
import { screenshotUrl } from "../../api.ts";
import { t } from "../../i18n.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { Badge } from "../ui/badge.tsx";
import {
  anchoredScreenshotPan,
  clampScreenshotIndex,
  clampScreenshotPan,
  nextScreenshotIndex,
  SCREENSHOT_PHASE_KEYS,
  screenshotBatchSource,
  type ScreenshotPoint,
} from "./screenshotEvidence.ts";

const MIN_SCALE = 0.5;
const MAX_SCALE = 8;
const WHEEL_SENSITIVITY = 0.0015;
const CLICK_SLOP_PX = 4;
const PAN_VISIBLE_MARGIN = 24;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function ScreenshotLightbox({
  requirementId,
  batch,
  index,
  onIndexChange,
  onClose,
}: {
  requirementId: string;
  batch: ScreenshotBatch;
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}) {
  const language = useUiStore((state) => state.language);
  const shots = batch.shots;
  const safeIndex = clampScreenshotIndex(index, shots.length);
  const shot = shots[safeIndex] ?? null;
  const actionsRef = useRef<DialogRootActions | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState<ScreenshotPoint>({ x: 0, y: 0 });
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    basePan: ScreenshotPoint;
    moved: number;
    downOnStage: boolean;
  } | null>(null);

  // 切换截图时视角复位，避免下一张继承上一张的缩放、旋转和平移。
  useEffect(() => {
    setScale(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
  }, [shot?.id]);

  // 挂载时记录触发元素，卸载后把焦点还给它（Base UI 之外再兜底一次）。
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  // 量取 stage 可用区域，窗口尺寸变化时重新适配。
  // 使用回调 ref：Base UI 的 Portal 可能在首帧之后才挂载子树，空依赖 useEffect 会错过节点。
  const stageObserverRef = useRef<ResizeObserver | null>(null);
  const attachStage = useCallback((element: HTMLDivElement | null) => {
    stageRef.current = element;
    stageObserverRef.current?.disconnect();
    stageObserverRef.current = null;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const width = element.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
      const height = element.clientHeight - Number.parseFloat(style.paddingTop) - Number.parseFloat(style.paddingBottom);
      setStage({ width: Math.max(0, width), height: Math.max(0, height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    stageObserverRef.current = observer;
  }, []);
  useEffect(() => () => stageObserverRef.current?.disconnect(), []);

  const rotated = rotation % 180 !== 0;
  const fitScale =
    natural && stage.width > 0 && stage.height > 0
      ? Math.min(
          stage.width / (rotated ? natural.height : natural.width),
          stage.height / (rotated ? natural.width : natural.height),
        )
      : 1;
  const displayScale = fitScale * scale;

  const clampPan = useCallback(
    (next: ScreenshotPoint, nextScale: number): ScreenshotPoint => {
      if (!natural || stage.width === 0 || stage.height === 0) return next;
      const rendered = fitScale * nextScale;
      const radians = (rotation * Math.PI) / 180;
      const cos = Math.abs(Math.cos(radians));
      const sin = Math.abs(Math.sin(radians));
      const boxWidth = cos * natural.width * rendered + sin * natural.height * rendered;
      const boxHeight = sin * natural.width * rendered + cos * natural.height * rendered;
      return clampScreenshotPan(next, {
        boxWidth,
        boxHeight,
        stageWidth: stage.width,
        stageHeight: stage.height,
        visibleMargin: PAN_VISIBLE_MARGIN,
      });
    },
    [fitScale, natural, rotation, stage.height, stage.width],
  );

  const applyZoom = useCallback(
    (nextScale: number, anchor?: { clientX: number; clientY: number }) => {
      const clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
      if (Math.abs(clamped - scale) < 0.0001) return;
      let anchorPoint: ScreenshotPoint | null = null;
      if (anchor && stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect();
        anchorPoint = {
          x: anchor.clientX - (rect.left + rect.width / 2),
          y: anchor.clientY - (rect.top + rect.height / 2),
        };
      }
      const nextPan = anchoredScreenshotPan(pan, scale, clamped, anchorPoint);
      setScale(clamped);
      setPan(clampPan(nextPan, clamped));
    },
    [clampPan, pan, scale],
  );

  // 滚轮直接缩放且阻止页面滚动；带 ctrlKey 的触控板捏合也由灯箱接管。
  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerHeight : 1;
      const factor = Math.exp(-event.deltaY * unit * WHEEL_SENSITIVITY);
      applyZoom(scale * factor, { clientX: event.clientX, clientY: event.clientY });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [applyZoom, scale]);

  const rotate = useCallback((delta: number) => {
    setRotation((previous) => (previous + delta + 360) % 360);
    setPan({ x: 0, y: 0 });
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setRotation(0);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    if (!plain) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onIndexChange(nextScreenshotIndex(safeIndex, shots.length, event.key === "ArrowRight" ? 1 : -1));
      return;
    }
    if (event.key === "+" || event.key === "=" || event.key === "-" || event.key === "_") {
      event.preventDefault();
      event.stopPropagation();
      applyZoom(scale * (event.key === "-" || event.key === "_" ? 1 / 1.25 : 1.25));
      return;
    }
    if (event.key === "0") {
      event.preventDefault();
      event.stopPropagation();
      resetView();
      return;
    }
    if (event.key.toLowerCase() === "r") {
      event.preventDefault();
      event.stopPropagation();
      rotate(event.shiftKey ? -90 : 90);
    }
  };

  const beginPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const stageElement = stageRef.current;
    const downOnStage = event.target === stageElement;
    const startsOnImage = event.target === imageRef.current;
    dragRef.current = {
      active: startsOnImage && scale > 1,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      basePan: pan,
      moved: 0,
      downOnStage,
    };
    if (dragRef.current.active) stageElement?.setPointerCapture(event.pointerId);
  };

  const movePointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    drag.moved = Math.max(drag.moved, Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY));
    if (!drag.active) return;
    event.preventDefault();
    setPan(
      clampPan(
        {
          x: drag.basePan.x + event.clientX - drag.startX,
          y: drag.basePan.y + event.clientY - drag.startY,
        },
        scale,
      ),
    );
  };

  const endPointer = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (stageRef.current?.hasPointerCapture(event.pointerId)) {
      stageRef.current.releasePointerCapture(event.pointerId);
    }
    if (!drag.active && drag.downOnStage && drag.moved <= CLICK_SLOP_PX) {
      actionsRef.current?.close();
    }
  };

  if (!shot) return null;

  const source = screenshotBatchSource(batch);
  const phaseLabel = shot.phase ? t(language, SCREENSHOT_PHASE_KEYS[shot.phase]) : null;
  const imageStyle = natural
    ? {
        width: `${natural.width}px`,
        height: `${natural.height}px`,
        maxWidth: "none",
        maxHeight: "none",
        transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${displayScale}) rotate(${rotation}deg)`,
      }
    : undefined;

  return (
    <DialogPrimitive.Root
      modal
      open
      actionsRef={actionsRef}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="screenshot-lightbox-backdrop" />
        <DialogPrimitive.Popup
          className="screenshot-lightbox"
          data-testid="screenshot-lightbox"
          onKeyDownCapture={handleKeyDown}
        >
          <div
            className="screenshot-lightbox-ambient"
            style={{ backgroundImage: `url(${screenshotUrl(requirementId, shot.id)})` }}
            aria-hidden="true"
          />

          <header className="screenshot-lightbox-top">
            <div className="screenshot-lightbox-heading">
              <DialogPrimitive.Title className="screenshot-lightbox-title">{shot.label}</DialogPrimitive.Title>
              <DialogPrimitive.Description className="screenshot-lightbox-counter">
                {t(language, "shot.counter", {
                  index: safeIndex + 1,
                  total: shots.length,
                  viewport: shot.viewport,
                  theme:
                    shot.theme === "dark" ? t(language, "shot.theme.dark") : t(language, "shot.theme.light"),
                })}
              </DialogPrimitive.Description>
            </div>
            <div className="screenshot-lightbox-toolbar">
              <button
                type="button"
                className="screenshot-lightbox-tool"
                aria-label={t(language, "shot.rotateCcw")}
                title={t(language, "shot.rotateCcw")}
                data-testid="screenshot-lightbox-rotate-ccw"
                onClick={() => rotate(-90)}
              >
                <Icon icon={RotateCcw} size={20} />
              </button>
              <button
                type="button"
                className="screenshot-lightbox-tool"
                aria-label={t(language, "shot.rotateCw")}
                title={t(language, "shot.rotateCw")}
                data-testid="screenshot-lightbox-rotate-cw"
                onClick={() => rotate(90)}
              >
                <Icon icon={RotateCw} size={20} />
              </button>
              <button
                type="button"
                className="screenshot-lightbox-tool"
                aria-label={t(language, "shot.zoomOut")}
                title={t(language, "shot.zoomOut")}
                data-testid="screenshot-lightbox-zoom-out"
                onClick={() => applyZoom(scale / 1.25)}
              >
                <Icon icon={ZoomOut} size={20} />
              </button>
              <span className="screenshot-lightbox-zoom" data-testid="screenshot-lightbox-zoom" aria-live="polite">
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                className="screenshot-lightbox-tool"
                aria-label={t(language, "shot.zoomIn")}
                title={t(language, "shot.zoomIn")}
                data-testid="screenshot-lightbox-zoom-in"
                onClick={() => applyZoom(scale * 1.25)}
              >
                <Icon icon={ZoomIn} size={20} />
              </button>
              <button
                type="button"
                className="screenshot-lightbox-tool"
                aria-label={t(language, "shot.resetView")}
                title={t(language, "shot.resetView")}
                data-testid="screenshot-lightbox-reset"
                onClick={resetView}
              >
                <Icon icon={RefreshCcw} size={20} />
              </button>
              <DialogPrimitive.Close
                className="screenshot-lightbox-tool is-close"
                aria-label={t(language, "common.close")}
                title={t(language, "common.close")}
                data-testid="screenshot-lightbox-close"
              >
                <Icon icon={X} size={20} />
              </DialogPrimitive.Close>
            </div>
          </header>

          <div
            ref={attachStage}
            className={`screenshot-lightbox-stage${scale > 1 ? " is-zoomed" : ""}`}
            data-testid="screenshot-lightbox-stage"
            onPointerDown={beginPointer}
            onPointerMove={movePointer}
            onPointerUp={endPointer}
            onPointerCancel={() => {
              dragRef.current = null;
            }}
          >
            {shots.length > 1 && (
              <button
                type="button"
                className="screenshot-lightbox-nav is-prev"
                aria-label={t(language, "shot.prev")}
                data-testid="screenshot-lightbox-prev"
                onClick={() => onIndexChange(nextScreenshotIndex(safeIndex, shots.length, -1))}
              >
                <Icon icon={ChevronLeft} size={20} />
              </button>
            )}
            <img
              key={shot.id}
              ref={imageRef}
              className="screenshot-lightbox-image"
              data-testid="screenshot-lightbox-image"
              src={screenshotUrl(requirementId, shot.id)}
              alt={shot.label}
              decoding="async"
              draggable={false}
              style={imageStyle}
              onLoad={(event) => {
                const element = event.currentTarget;
                if (element.naturalWidth > 0 && element.naturalHeight > 0) {
                  setNatural({ width: element.naturalWidth, height: element.naturalHeight });
                }
              }}
              onDoubleClick={(event) => {
                if (event.target !== imageRef.current) return;
                event.stopPropagation();
                applyZoom(scale > 1.01 ? 1 : 2);
              }}
            />
            {shots.length > 1 && (
              <button
                type="button"
                className="screenshot-lightbox-nav is-next"
                aria-label={t(language, "shot.next")}
                data-testid="screenshot-lightbox-next"
                onClick={() => onIndexChange(nextScreenshotIndex(safeIndex, shots.length, 1))}
              >
                <Icon icon={ChevronRight} size={20} />
              </button>
            )}
          </div>

          <footer className="screenshot-lightbox-bottom">
            <div className="screenshot-lightbox-meta" data-testid="screenshot-lightbox-meta">
              <div className="screenshot-lightbox-meta-row">
                <span className="screenshot-lightbox-meta-label">{t(language, "shot.sourceLabel")}</span>
                <Badge
                  variant={source === "scenario" ? "success" : "secondary"}
                  size="sm"
                  className="screenshot-lightbox-badge"
                  data-testid="screenshot-lightbox-source"
                >
                  {t(language, source === "scenario" ? "shot.source.scenario" : "shot.source.matrix")}
                </Badge>
                {phaseLabel && shot.phase && (
                  <>
                    <span className="screenshot-lightbox-meta-label">{t(language, "shot.phaseLabel")}</span>
                    <Badge
                      variant={shot.phase === "before" ? "secondary" : "success"}
                      size="sm"
                      className="screenshot-lightbox-badge"
                    >
                      {phaseLabel}
                    </Badge>
                  </>
                )}
              </div>
              <div className="screenshot-lightbox-meta-line" data-testid="screenshot-lightbox-description">
                <span className="screenshot-lightbox-meta-label">
                  {t(language, "shot.descriptionLabelWithColon")}
                </span>
                {shot.description || t(language, "shot.noDescription")}
              </div>
              {shot.criterionIds && shot.criterionIds.length > 0 && (
                <div className="screenshot-lightbox-meta-line" data-testid="screenshot-lightbox-criteria">
                  <span className="screenshot-lightbox-meta-label">{t(language, "shot.criteriaLabelWithColon")}</span>
                  {shot.criterionIds.join(", ")}
                </div>
              )}
            </div>
            {shots.length > 1 && (
              <div
                className="screenshot-lightbox-filmstrip"
                data-testid="screenshot-lightbox-filmstrip"
                aria-label={t(language, "shot.filmstrip")}
              >
                {shots.map((item, itemIndex) => (
                  <button
                    key={item.id}
                    type="button"
                    className="screenshot-lightbox-filmstrip-item"
                    aria-label={item.label}
                    aria-current={itemIndex === safeIndex ? "true" : undefined}
                    data-testid={`screenshot-lightbox-thumb-${item.id}`}
                    onClick={() => onIndexChange(itemIndex)}
                  >
                    <img src={screenshotUrl(requirementId, item.id)} alt="" loading="lazy" draggable={false} />
                  </button>
                ))}
              </div>
            )}
          </footer>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
