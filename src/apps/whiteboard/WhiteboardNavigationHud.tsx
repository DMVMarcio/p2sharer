import type { RefObject } from 'react';
import { FlipHorizontal, Grid, Maximize, Maximize2, Minimize, SlidersHorizontal, ZoomIn, ZoomOut } from 'lucide-react';
import { TooltipButton } from '../../components/common/overlays/TooltipButton';
import { t } from '../../i18n';

/** Zoom, fit, mirror, pixel grid, canvas settings and fullscreen controls over the board. */
export function WhiteboardNavigationHud({
  zoomHintRef,
  zoomPercent,
  onZoom,
  onFit,
  mirrorView,
  onToggleMirror,
  showGrid,
  onToggleGrid,
  onOpenCanvasSettings,
  fullscreen,
  onToggleFullscreen,
}: {
  /** The zoom label is also updated directly during gestures, without a render. */
  zoomHintRef: RefObject<HTMLSpanElement | null>;
  zoomPercent: number;
  /** Zooms around the stage center; positive deltas zoom out, like the wheel. */
  onZoom(delta: number): void;
  onFit(): void;
  mirrorView: boolean;
  onToggleMirror(): void;
  showGrid: boolean;
  onToggleGrid(): void;
  onOpenCanvasSettings?(): void;
  fullscreen: boolean;
  onToggleFullscreen?(): void;
}) {
  return (
    <div
      className="whiteboard-navigation-hud"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <TooltipButton
        tooltip={t('whiteboard.zoomOut')}
        aria-label={t('whiteboard.zoomOut')}
        className="room-app-notepad-tool whiteboard-hud-btn"
        onClick={() => onZoom(120)}
      >
        <ZoomOut size={13} />
      </TooltipButton>
      <span ref={zoomHintRef} className="whiteboard-navigation-hint">
        {zoomPercent}%
      </span>
      <TooltipButton
        tooltip={t('whiteboard.zoomIn')}
        aria-label={t('whiteboard.zoomIn')}
        className="room-app-notepad-tool whiteboard-hud-btn"
        onClick={() => onZoom(-120)}
      >
        <ZoomIn size={13} />
      </TooltipButton>
      <TooltipButton
        tooltip={t('whiteboard.fitCanvas')}
        aria-label={t('whiteboard.fitCanvas')}
        className="room-app-notepad-tool whiteboard-hud-btn"
        onClick={onFit}
      >
        <Maximize2 size={13} />
      </TooltipButton>
      <TooltipButton
        tooltip={t('whiteboard.mirrorView')}
        aria-label={t('whiteboard.mirrorView')}
        aria-pressed={mirrorView}
        className={`room-app-notepad-tool whiteboard-hud-btn ${mirrorView ? 'active' : ''}`}
        onClick={onToggleMirror}
      >
        <FlipHorizontal size={13} />
      </TooltipButton>
      <TooltipButton
        tooltip={t('whiteboard.pixelGrid')}
        aria-label={t('whiteboard.pixelGrid')}
        aria-pressed={showGrid}
        className={`room-app-notepad-tool whiteboard-hud-btn ${showGrid ? 'active' : ''}`}
        onClick={onToggleGrid}
      >
        <Grid size={13} />
      </TooltipButton>
      {(onOpenCanvasSettings || onToggleFullscreen) && (
        <>
          <span className="whiteboard-hud-divider" aria-hidden="true" />
          {onOpenCanvasSettings && (
            <TooltipButton
              tooltip={t('whiteboard.canvasSettings')}
              aria-label={t('whiteboard.canvasSettings')}
              className="room-app-notepad-tool whiteboard-hud-btn"
              onClick={onOpenCanvasSettings}
            >
              <SlidersHorizontal size={13} />
            </TooltipButton>
          )}
          {onToggleFullscreen && (
            <TooltipButton
              tooltip={t(fullscreen ? 'browser.exitFullscreen' : 'browser.fullscreen')}
              aria-label={t(fullscreen ? 'browser.exitFullscreen' : 'browser.fullscreen')}
              aria-pressed={fullscreen}
              className="room-app-notepad-tool whiteboard-hud-btn"
              onClick={onToggleFullscreen}
            >
              {fullscreen ? <Minimize size={13} /> : <Maximize size={13} />}
            </TooltipButton>
          )}
        </>
      )}
    </div>
  );
}
