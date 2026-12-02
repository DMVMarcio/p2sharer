import {
  boardLayerBounds,
  brushProfile,
  DEFAULT_BOARD_LAYER,
  expandSymmetryPointLists,
  shapeOpacity,
  type BoardBlendMode,
  type BoardLayer,
  type BoardPoint,
  type BoardShape,
} from './whiteboard_scene';
import type { BoardBox } from '../shared/whiteboard_interaction';
import { applySurfaceTransfer } from './whiteboard_brushes';
import {
  applyClipPolygon,
  buildFinalizedSegments,
  buildTailSegment,
  clampRect,
  copyPatchClamped,
  unionRects,
  type DirtyRect,
} from './whiteboard_canvas_geometry';
import { WhiteboardBrushEngine } from './whiteboard_brush_engine';
import { renderShapeOntoLayer } from './whiteboard_shape_raster';

export type { DirtyRect } from './whiteboard_canvas_geometry';

export interface LayerCompositeItem {
  id: string;
  canvas: HTMLCanvasElement;
  version: number;
  dirtyRect: DirtyRect | null;
  x: number;
  y: number;
  opacity: number;
  blendMode: BoardBlendMode;
  clipping: boolean;
  isBase: boolean;
  baseLayerId: string | null;
  resizeTransform?: { from: BoardBox; to: BoardBox };
}

export interface SyncLayersResult {
  layers: LayerCompositeItem[];
  changed: boolean;
  compositeKey: string;
}

interface LayerCanvasEntry {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  renderedIds: string[];
  alphaLock: boolean;
  width: number;
  height: number;
  version: number;
}

interface LiveStrokeSession {
  shapeId: string;
  layerId: string;
  layerVersion: number;
  signature: string;
  alphaLock: boolean;
  finalizedEndIdx: number;
  residuals: number[];
  dabCounts: number[];
  arcLengths: number[];
  pixelCells: Array<{ gx: number; gy: number } | null>;
  carryCanvases: HTMLCanvasElement[];
  dirtyRect: DirtyRect | null;
  tipRect: DirtyRect | null;
  lastOpacity: number;
  mode: 'stamp' | 'pixel' | 'smudge' | 'blur';
}

function shapeSignature(s: BoardShape): string {
  const clipLen = s.clipPolygon?.length ?? 0;
  return `${s.id}:${s.order}:${s.x}:${s.y}:${s.scaleX ?? 1}:${s.scaleY ?? 1}:${s.points.length}:${s.points[0]?.x ?? 0}:${s.points[0]?.y ?? 0}:${s.color}:${s.secondaryColor ?? ''}:${s.opacity ?? 100}:${s.width}:${s.brushType ?? ''}:${s.hardness ?? ''}:${s.flow ?? ''}:${s.spacing ?? ''}:${s.symmetry ?? ''}:${s.filled}:${s.smoothing ?? 0}:${s.flipX ? 1 : 0}:${s.flipY ? 1 : 0}:${clipLen}`;
}

function liveSessionSignature(s: BoardShape, alphaLock: boolean): string {
  const clipLen = s.clipPolygon?.length ?? 0;
  return `${s.tool}:${s.brushType ?? ''}:${s.color}:${s.width}:${s.flow ?? ''}:${s.hardness ?? ''}:${s.spacing ?? ''}:${s.symmetry ?? ''}:${s.smoothing ?? 0}:${s.pressureSize !== false ? 1 : 0}:${s.pressureOpacity !== false ? 1 : 0}:${alphaLock ? 1 : 0}:${clipLen}:${s.x}:${s.y}:${s.scaleX ?? 1}:${s.scaleY ?? 1}`;
}

function getLiveStrokeMode(s: BoardShape): LiveStrokeSession['mode'] | null {
  if (s.tool === 'eraser') return 'stamp';
  if (s.tool !== 'brush') return null;
  if (s.brushType === 'pixel') return 'pixel';
  if (s.brushType === 'smudge') return 'smudge';
  if (s.brushType === 'blur') return 'blur';
  return 'stamp';
}

/**
 * Per-layer offscreen 2D rasterizer and incremental brush engine for Whiteboard.
 * Maintains exact-resolution offscreen layer canvases, incremental live stroke
 * buffers for all brush types, dirty rectangles, thumbnail generation, and pixel sampling.
 */
export class WhiteboardCanvas2DRenderer {
  private layerCache = new Map<string, LayerCanvasEntry>();
  private readonly brush = new WhiteboardBrushEngine();
  private scratchCanvas: HTMLCanvasElement | null = null;
  private scratchCtx: CanvasRenderingContext2D | null = null;
  private scratchVersion = 0;
  private strokeCanvas: HTMLCanvasElement | null = null;
  private strokeCtx: CanvasRenderingContext2D | null = null;
  private sampleCanvas: HTMLCanvasElement | null = null;
  private sampleCtx: CanvasRenderingContext2D | null = null;
  private sampleMaskCanvas: HTMLCanvasElement | null = null;
  private sampleMaskCtx: CanvasRenderingContext2D | null = null;
  private imageElements = new Map<string, HTMLImageElement>();
  private unsupportedCanvas = new WeakSet<HTMLCanvasElement>();
  private liveSession: LiveStrokeSession | null = null;
  private nonIncrementalPrevRect: DirtyRect | null = null;
  private lastCompositeKey = '';
  private lastSyncLayers: LayerCompositeItem[] = [];

  private ensureScratch(
    width: number,
    height: number,
  ): {
    scratchCanvas: HTMLCanvasElement;
    scratchCtx: CanvasRenderingContext2D;
    strokeCanvas: HTMLCanvasElement;
    strokeCtx: CanvasRenderingContext2D;
  } | null {
    if (typeof document === 'undefined') return null;
    if (!this.scratchCanvas || this.scratchCanvas.width !== width || this.scratchCanvas.height !== height) {
      this.scratchCanvas = document.createElement('canvas');
      this.scratchCanvas.width = width;
      this.scratchCanvas.height = height;
      this.scratchCtx = this.scratchCanvas.getContext('2d');
      this.liveSession = null;
      this.nonIncrementalPrevRect = null;
    }
    if (!this.strokeCanvas || this.strokeCanvas.width !== width || this.strokeCanvas.height !== height) {
      this.strokeCanvas = document.createElement('canvas');
      this.strokeCanvas.width = width;
      this.strokeCanvas.height = height;
      this.strokeCtx = this.strokeCanvas.getContext('2d', { willReadFrequently: true });
      this.liveSession = null;
      this.nonIncrementalPrevRect = null;
    }
    if (!this.scratchCtx || !this.strokeCtx || typeof this.scratchCtx.drawImage !== 'function') return null;
    return {
      scratchCanvas: this.scratchCanvas,
      scratchCtx: this.scratchCtx,
      strokeCanvas: this.strokeCanvas,
      strokeCtx: this.strokeCtx,
    };
  }

  registerImage(hash: string, img: HTMLImageElement): void {
    this.imageElements.set(hash, img);
    this.layerCache.clear();
    this.liveSession = null;
    this.lastCompositeKey = '';
  }

  private updateIncrementalLiveStroke(
    entry: LayerCanvasEntry,
    scratchCanvas: HTMLCanvasElement,
    scratchCtx: CanvasRenderingContext2D,
    strokeCanvas: HTMLCanvasElement,
    strokeCtx: CanvasRenderingContext2D,
    d: BoardShape,
    width: number,
    height: number,
    alphaLock: boolean,
    getCompositeSample?: () => Uint8ClampedArray | null,
    isFinal = false,
  ): DirtyRect | null {
    const sig = liveSessionSignature(d, alphaLock);
    const liveMode = getLiveStrokeMode(d);
    const sx = d.scaleX ?? 1,
      sy = d.scaleY ?? 1;
    const tx = d.x ?? 0,
      ty = d.y ?? 0;
    const scaleAvg = (sx + sy) / 2;
    const opacity = shapeOpacity(d);

    let session = this.liveSession;
    const matchesExisting = Boolean(
      session &&
      liveMode !== null &&
      session.mode === liveMode &&
      session.shapeId === d.id &&
      session.layerId === (d.layerId ?? DEFAULT_BOARD_LAYER) &&
      session.layerVersion === entry.version &&
      session.signature === sig &&
      d.points.length >= Math.max(1, session.finalizedEndIdx + 1),
    );

    if (!session || !matchesExisting || liveMode === null) {
      if (liveMode === null) {
        this.liveSession = null;
        const approxBounds = this.estimateShapeDirtyRect(d, width, height);
        const clearRegion = unionRects(this.nonIncrementalPrevRect, approxBounds);
        scratchCtx.clearRect(0, 0, width, height);
        scratchCtx.drawImage(entry.canvas, 0, 0);
        const nextRect = renderShapeOntoLayer(
          this.brush,
          this.imageElements,
          scratchCtx,
          scratchCanvas,
          strokeCtx,
          strokeCanvas,
          d,
          width,
          height,
          alphaLock,
          clearRegion,
          getCompositeSample,
        );
        const dirty = unionRects(this.nonIncrementalPrevRect, nextRect);
        this.nonIncrementalPrevRect = nextRect;
        return dirty ?? { x: 0, y: 0, w: width, h: height };
      }

      // Initialize a fresh incremental stroke session
      this.nonIncrementalPrevRect = null;
      scratchCtx.clearRect(0, 0, width, height);
      scratchCtx.drawImage(entry.canvas, 0, 0);
      strokeCtx.clearRect(0, 0, width, height);
      const copyCount = expandSymmetryPointLists([{ x: 0, y: 0 }], d.symmetry, width / 2, height / 2).length;
      const rad = Math.max(2, d.width * 0.55 * scaleAvg);
      const diam = Math.max(4, Math.ceil(rad * 2));
      const carryCanvases: HTMLCanvasElement[] = [];
      if (liveMode === 'smudge') {
        for (let c = 0; c < copyCount; c++) {
          const cc = document.createElement('canvas');
          cc.width = diam;
          cc.height = diam;
          carryCanvases.push(cc);
        }
      }
      session = {
        shapeId: d.id,
        layerId: d.layerId ?? DEFAULT_BOARD_LAYER,
        layerVersion: entry.version,
        signature: sig,
        alphaLock,
        finalizedEndIdx: -1,
        residuals: new Array(copyCount).fill(0),
        dabCounts: new Array(copyCount).fill(0),
        arcLengths: new Array(copyCount).fill(0),
        pixelCells: new Array(copyCount).fill(null),
        carryCanvases,
        dirtyRect: null,
        tipRect: null,
        lastOpacity: opacity,
        mode: liveMode,
      };
      this.liveSession = session;
    }

    const mappedPoints = d.points.map((p) => ({
      x: tx + p.x * sx,
      y: ty + p.y * sy,
      ...(p.p !== undefined ? { p: p.p } : {}),
    }));
    const symmetryLists = expandSymmetryPointLists(mappedPoints, d.symmetry, width / 2, height / 2);
    const hasPressure = d.points.some((p) => p.p !== undefined);
    const profile = brushProfile(d, hasPressure);
    const hasSubdivide = Boolean(d.smoothing) || Boolean(d.brushType) || hasPressure;
    const targetEndIdx = d.points.length - 1;

    // 1. Incremental Pixel Art Brush
    if (session.mode === 'pixel') {
      const cell = Math.max(1, Math.round(d.width * scaleAvg));
      strokeCtx.save();
      strokeCtx.fillStyle = d.color;
      let stepRect: DirtyRect | null = null;
      if (d.points.length === 1 && session.finalizedEndIdx < 0) {
        for (let c = 0; c < symmetryLists.length; c++) {
          const { bounds, lastCell } = this.brush.stepPixelSegment(strokeCtx, symmetryLists[c], cell, null);
          session.pixelCells[c] = lastCell;
          stepRect = unionRects(stepRect, bounds);
        }
        session.finalizedEndIdx = 0;
        session.dirtyRect = unionRects(session.dirtyRect, stepRect);
      } else if (d.points.length >= 2 && targetEndIdx > session.finalizedEndIdx) {
        const fromIdx = Math.max(0, session.finalizedEndIdx);
        for (let c = 0; c < symmetryLists.length; c++) {
          const segPts = symmetryLists[c].slice(fromIdx, targetEndIdx + 1);
          const { bounds, lastCell } = this.brush.stepPixelSegment(strokeCtx, segPts, cell, session.pixelCells[c]);
          session.pixelCells[c] = lastCell;
          stepRect = unionRects(stepRect, bounds);
        }
        session.finalizedEndIdx = targetEndIdx;
        session.dirtyRect = unionRects(session.dirtyRect, stepRect);
      }
      strokeCtx.restore();

      const opacityChanged = Math.abs(opacity - session.lastOpacity) > 0.001;
      session.lastOpacity = opacity;
      const dirtyOnScratch = clampRect(opacityChanged ? session.dirtyRect : stepRect, width, height);
      if (dirtyOnScratch) {
        const { x, y, w, h } = dirtyOnScratch;
        scratchCtx.save();
        scratchCtx.beginPath();
        scratchCtx.rect(x, y, w, h);
        scratchCtx.clip();
        scratchCtx.clearRect(x, y, w, h);
        scratchCtx.drawImage(entry.canvas, x, y, w, h, x, y, w, h);
        applyClipPolygon(scratchCtx, d.clipPolygon, tx, ty, sx, sy);
        if (alphaLock) scratchCtx.globalCompositeOperation = 'source-atop';
        scratchCtx.globalAlpha = opacity;
        scratchCtx.drawImage(strokeCanvas, x, y, w, h, x, y, w, h);
        scratchCtx.restore();
      }
      return dirtyOnScratch;
    }

    // 2. Incremental Pro Smudge Brush (mutates scratchCanvas directly per step!)
    if (session.mode === 'smudge') {
      const rad = Math.max(2, d.width * 0.55 * scaleAvg);
      const diam = Math.max(4, Math.ceil(rad * 2));
      const stepDist = Math.max(1.2, rad * 0.22);
      const hardness01 = Math.max(0.05, Math.min(1, (d.hardness ?? 30) / 100));
      const flow01 = Math.max(0.05, Math.min(1, (d.flow ?? 68) / 100));
      const carryWeight = 0.4 + 0.52 * flow01;
      const pickupWeight = 1 - carryWeight;
      const depositAlpha = Math.max(0.08, Math.min(0.95, opacity * (0.35 + 0.65 * flow01)));
      const softMask = this.brush.tipLib.getSoftMaskTip(hardness01);

      let stepRect: DirtyRect | null = null;
      if (d.points.length === 1 && session.finalizedEndIdx < 0) {
        for (let c = 0; c < symmetryLists.length; c++) {
          const carryCtx = session.carryCanvases[c]?.getContext('2d');
          if (carryCtx && symmetryLists[c].length) {
            copyPatchClamped(scratchCanvas, symmetryLists[c][0].x, symmetryLists[c][0].y, diam, carryCtx);
          }
        }
        session.finalizedEndIdx = 0;
      } else if (d.points.length >= 2 && targetEndIdx > session.finalizedEndIdx) {
        const fromIdx = Math.max(0, session.finalizedEndIdx);
        const initializeCarry = session.finalizedEndIdx < 0;
        for (let c = 0; c < symmetryLists.length; c++) {
          const segPts = buildFinalizedSegments(symmetryLists[c], fromIdx, targetEndIdx, Boolean(d.smoothing), false);
          const carry = session.carryCanvases[c];
          if (segPts.length && carry) {
            const { bounds, residual } = this.brush.stepSmudgeSegment(
              scratchCtx,
              scratchCanvas,
              carry,
              segPts,
              d,
              rad,
              diam,
              stepDist,
              pickupWeight,
              depositAlpha,
              softMask,
              alphaLock,
              tx,
              ty,
              sx,
              sy,
              session.residuals[c] ?? 0,
              initializeCarry,
            );
            session.residuals[c] = residual;
            stepRect = unionRects(stepRect, bounds);
          }
        }
        session.finalizedEndIdx = targetEndIdx;
        session.dirtyRect = unionRects(session.dirtyRect, stepRect);
      }
      return stepRect;
    }

    // 3. Incremental Pro Blur Brush (mutates scratchCanvas directly per step!)
    if (session.mode === 'blur') {
      const rad = Math.max(3, d.width * 0.6 * scaleAvg);
      const diam = Math.max(6, Math.ceil(rad * 2));
      const hardness01 = Math.max(0.05, Math.min(1, (d.hardness ?? 25) / 100));
      const flow01 = Math.max(0.05, Math.min(1, (d.flow ?? 60) / 100));
      const blurPx = Math.max(1.5, Math.min(18, rad * 0.38 * (0.4 + 0.6 * flow01)));
      const pad = Math.ceil(blurPx * 2.5) + 2;
      const stepDist = Math.max(2, rad * 0.32);
      const dabAlpha = Math.max(0.1, Math.min(0.9, opacity * flow01 * 0.72));
      const softMask = this.brush.tipLib.getSoftMaskTip(hardness01);

      let stepRect: DirtyRect | null = null;
      if (d.points.length === 1 && session.finalizedEndIdx < 0) {
        for (let c = 0; c < symmetryLists.length; c++) {
          const { bounds } = this.brush.stepBlurSegment(
            scratchCtx,
            scratchCanvas,
            symmetryLists[c],
            d,
            rad,
            diam,
            blurPx,
            pad,
            stepDist,
            dabAlpha,
            softMask,
            alphaLock,
            tx,
            ty,
            sx,
            sy,
            0,
            true,
          );
          stepRect = unionRects(stepRect, bounds);
        }
        session.finalizedEndIdx = 0;
        session.dirtyRect = unionRects(session.dirtyRect, stepRect);
      } else if (d.points.length >= 2 && targetEndIdx > session.finalizedEndIdx) {
        const fromIdx = Math.max(0, session.finalizedEndIdx);
        const stampStart = session.finalizedEndIdx < 0;
        for (let c = 0; c < symmetryLists.length; c++) {
          const segPts = buildFinalizedSegments(symmetryLists[c], fromIdx, targetEndIdx, Boolean(d.smoothing), false);
          if (segPts.length) {
            const { bounds, residual } = this.brush.stepBlurSegment(
              scratchCtx,
              scratchCanvas,
              segPts,
              d,
              rad,
              diam,
              blurPx,
              pad,
              stepDist,
              dabAlpha,
              softMask,
              alphaLock,
              tx,
              ty,
              sx,
              sy,
              session.residuals[c] ?? 0,
              stampStart,
            );
            session.residuals[c] = residual;
            stepRect = unionRects(stepRect, bounds);
          }
        }
        session.finalizedEndIdx = targetEndIdx;
        session.dirtyRect = unionRects(session.dirtyRect, stepRect);
      }
      return stepRect;
    }

    // 4. Incremental Stamp Brushes (Pencil, Pen, Brush, Airbrush, Watercolor, Marker, Eraser)
    const isEraser = d.tool === 'eraser';
    const hardness01 = isEraser
      ? Math.max(0.05, Math.min(1, (d.hardness ?? 85) / 100))
      : Math.max(0, Math.min(1, (d.hardness ?? profile.defaultHardness) / 100));
    const flow01 = isEraser ? 1 : Math.max(0.02, Math.min(1, (d.flow ?? profile.defaultFlow) / 100));
    const dabAlphaBase = isEraser
      ? 1
      : d.brushType === 'airbrush'
        ? flow01 * 0.34
        : d.brushType === 'watercolor'
          ? flow01 * 0.55
          : d.brushType === 'pencil'
            ? flow01 * 0.78
            : flow01;
    const tipColor = isEraser || d.brushType === 'pencil' || d.brushType === 'watercolor' ? '#000000' : d.color;
    const tip = this.brush.tipLib.getTip(tipColor, hardness01, isEraser ? 'pen' : d.brushType);

    let stepRect: DirtyRect | null = null;
    if (d.points.length === 1 && session.finalizedEndIdx < 0) {
      for (let c = 0; c < symmetryLists.length; c++) {
        const pts = symmetryLists[c];
        const { bounds, dabCount, arcLen } = this.brush.stampInterpolatedList(
          strokeCtx,
          pts,
          d,
          tip,
          profile,
          hasPressure,
          scaleAvg,
          dabAlphaBase,
          0,
          true,
          0,
          0,
        );
        session.dabCounts[c] = dabCount;
        session.arcLengths[c] = arcLen;
        stepRect = unionRects(stepRect, bounds);
      }
      session.finalizedEndIdx = 0;
      session.dirtyRect = unionRects(session.dirtyRect, stepRect);
    } else if (d.points.length >= 2 && targetEndIdx > session.finalizedEndIdx) {
      const fromIdx = Math.max(0, session.finalizedEndIdx);
      const toIdx = targetEndIdx;
      const stampStart = session.finalizedEndIdx < 0;
      for (let c = 0; c < symmetryLists.length; c++) {
        const pts = symmetryLists[c];
        const segPts = buildFinalizedSegments(pts, fromIdx, toIdx, Boolean(d.smoothing), hasSubdivide);
        if (segPts.length) {
          const { bounds, residual, dabCount, arcLen } = this.brush.stampInterpolatedList(
            strokeCtx,
            segPts,
            d,
            tip,
            profile,
            hasPressure,
            scaleAvg,
            dabAlphaBase,
            session.residuals[c] ?? 0,
            stampStart,
            session.dabCounts[c] ?? 0,
            session.arcLengths[c] ?? 0,
          );
          session.residuals[c] = residual;
          session.dabCounts[c] = dabCount;
          session.arcLengths[c] = arcLen;
          stepRect = unionRects(stepRect, bounds);
        }
      }
      session.finalizedEndIdx = toIdx;
      session.dirtyRect = unionRects(session.dirtyRect, stepRect);
    }

    // Tail segment finalization (on commit) or live preview (mid-stroke)
    let currentTipRect: DirtyRect | null = null;
    if (isFinal && hasSubdivide && d.points.length >= 2) {
      for (let c = 0; c < symmetryLists.length; c++) {
        const tailPts = buildTailSegment(symmetryLists[c], Boolean(d.smoothing), hasSubdivide);
        if (tailPts.length >= 2) {
          const { bounds, residual, dabCount, arcLen } = this.brush.stampInterpolatedList(
            strokeCtx,
            tailPts,
            d,
            tip,
            profile,
            hasPressure,
            scaleAvg,
            dabAlphaBase,
            session.residuals[c] ?? 0,
            false,
            session.dabCounts[c] ?? 0,
            session.arcLengths[c] ?? 0,
          );
          session.residuals[c] = residual;
          session.dabCounts[c] = dabCount;
          session.arcLengths[c] = arcLen;
          stepRect = unionRects(stepRect, bounds);
        }
      }
      session.dirtyRect = unionRects(session.dirtyRect, stepRect);
    }

    let tailLists: BoardPoint[][] | null = null;
    let tailApproxRect: DirtyRect | null = null;
    if (!isFinal && hasSubdivide && d.points.length >= 2) {
      tailLists = [];
      const pad = Math.max(8, profile.base * scaleAvg * (d.brushType === 'airbrush' ? 1.5 : 1.1) + 6);
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (let c = 0; c < symmetryLists.length; c++) {
        const tailPts = buildTailSegment(symmetryLists[c], Boolean(d.smoothing), hasSubdivide);
        tailLists.push(tailPts);
        for (let k = 0; k < tailPts.length; k++) {
          const p = tailPts[k];
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      }
      if (maxX >= minX) {
        tailApproxRect = clampRect(
          { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 },
          width,
          height,
        );
      }
    }

    const opacityChanged = Math.abs(opacity - session.lastOpacity) > (isFinal ? 0.001 : 0.03);
    if (opacityChanged || isFinal) {
      session.lastOpacity = opacity;
    }
    // Expand watercolor transfer slightly so outer-edge wet-rim re-evaluates cleanly without inner seams
    const expandedStep =
      d.brushType === 'watercolor' && stepRect
        ? clampRect({ x: stepRect.x - 3, y: stepRect.y - 3, w: stepRect.w + 6, h: stepRect.h + 6 }, width, height)
        : stepRect;
    const dirtyOnScratch = clampRect(
      unionRects(unionRects(session.tipRect, tailApproxRect), opacityChanged ? session.dirtyRect : expandedStep),
      width,
      height,
    );

    const hasLiveTail = Boolean(!isFinal && tailLists && tailLists.some((t) => t.length >= 2));
    const tipBuf = hasLiveTail ? this.brush.ensureTipBuffer(width, height) : null;
    if (dirtyOnScratch) {
      const { x, y, w, h } = dirtyOnScratch;
      let sourceStrokeCtx = strokeCtx;
      let sourceStrokeCanvas = strokeCanvas;

      if (tipBuf && tailLists) {
        const copyRect =
          d.brushType === 'watercolor'
            ? (clampRect({ x: x - 3, y: y - 3, w: w + 6, h: h + 6 }, width, height) ?? dirtyOnScratch)
            : dirtyOnScratch;
        tipBuf.ctx.save();
        tipBuf.ctx.globalAlpha = 1;
        tipBuf.ctx.globalCompositeOperation = 'source-over';
        tipBuf.ctx.clearRect(copyRect.x, copyRect.y, copyRect.w, copyRect.h);
        tipBuf.ctx.drawImage(
          strokeCanvas,
          copyRect.x,
          copyRect.y,
          copyRect.w,
          copyRect.h,
          copyRect.x,
          copyRect.y,
          copyRect.w,
          copyRect.h,
        );
        tipBuf.ctx.restore();
        for (let c = 0; c < symmetryLists.length; c++) {
          const tailPts = tailLists[c];
          if (tailPts.length >= 2) {
            const { bounds } = this.brush.stampInterpolatedList(
              tipBuf.ctx,
              tailPts,
              d,
              tip,
              profile,
              hasPressure,
              scaleAvg,
              dabAlphaBase,
              session.residuals[c] ?? 0,
              false,
              session.dabCounts[c] ?? 0,
              session.arcLengths[c] ?? 0,
            );
            currentTipRect = unionRects(currentTipRect, bounds);
          }
        }
        sourceStrokeCtx = tipBuf.ctx;
        sourceStrokeCanvas = tipBuf.canvas;
      }

      scratchCtx.save();
      scratchCtx.beginPath();
      scratchCtx.rect(x, y, w, h);
      scratchCtx.clip();
      scratchCtx.clearRect(x, y, w, h);
      scratchCtx.drawImage(entry.canvas, x, y, w, h, x, y, w, h);
      scratchCtx.restore();

      if (isEraser) {
        scratchCtx.save();
        applyClipPolygon(scratchCtx, d.clipPolygon, tx, ty, sx, sy);
        scratchCtx.globalCompositeOperation = 'destination-out';
        scratchCtx.globalAlpha = opacity;
        scratchCtx.drawImage(sourceStrokeCanvas, x, y, w, h, x, y, w, h);
        scratchCtx.restore();
      } else {
        applySurfaceTransfer(
          sourceStrokeCtx,
          scratchCtx,
          dirtyOnScratch,
          d.brushType,
          d.color,
          opacity,
          alphaLock,
          d.clipPolygon,
          tx,
          ty,
          sx,
          sy,
        );
      }
    }
    session.tipRect = currentTipRect;

    return dirtyOnScratch;
  }

  private estimateShapeDirtyRect(s: BoardShape, width: number, height: number): DirtyRect | null {
    if (!s.points.length) return null;
    const sx = s.scaleX ?? 1,
      sy = s.scaleY ?? 1;
    const tx = s.x ?? 0,
      ty = s.y ?? 0;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < s.points.length; i++) {
      const px = tx + s.points[i].x * sx;
      const py = ty + s.points[i].y * sy;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const pad = Math.max(8, s.width * Math.max(sx, sy) * 1.5);
    return clampRect(
      { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 },
      width,
      height,
    );
  }

  private buildCompositeSampleForBucket(
    layers: readonly BoardLayer[],
    currentLayerId: string,
    currentLayerCanvas: HTMLCanvasElement,
    width: number,
    height: number,
  ): Uint8ClampedArray | null {
    const comp = document.createElement('canvas');
    comp.width = width;
    comp.height = height;
    const cCtx = comp.getContext('2d');
    if (!cCtx) return null;
    for (const l of layers) {
      if (l.hidden || l.deleted) continue;
      const src = l.id === currentLayerId ? currentLayerCanvas : this.layerCache.get(l.id)?.canvas;
      if (!src) continue;
      cCtx.save();
      cCtx.globalAlpha = Math.max(0, Math.min(100, l.opacity ?? 100)) / 100;
      if (l.blendMode && l.blendMode !== 'normal') cCtx.globalCompositeOperation = l.blendMode;
      cCtx.drawImage(src, l.x, l.y);
      cCtx.restore();
    }
    return cCtx.getImageData(0, 0, width, height).data;
  }

  private ensureLayerEntry(
    layer: BoardLayer,
    committedShapes: readonly BoardShape[],
    width: number,
    height: number,
    scratch: {
      scratchCanvas: HTMLCanvasElement;
      scratchCtx: CanvasRenderingContext2D;
      strokeCanvas: HTMLCanvasElement;
      strokeCtx: CanvasRenderingContext2D;
    },
    skipRebuild: boolean,
    allLayers?: readonly BoardLayer[],
  ): { entry: LayerCanvasEntry; changed: boolean; dirtyRect: DirtyRect | null } | null {
    const alphaLock = Boolean(layer.alphaLock);
    let entry = this.layerCache.get(layer.id);
    let created = false;
    if (!entry || entry.width !== width || entry.height !== height) {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const lCtx = c.getContext('2d');
      if (!lCtx) return null;
      entry = { canvas: c, ctx: lCtx, renderedIds: [], alphaLock, width, height, version: 1 };
      this.layerCache.set(layer.id, entry);
      created = true;
    }

    if (skipRebuild) {
      return { entry, changed: created, dirtyRect: null };
    }

    const nextIds = committedShapes.map(shapeSignature);
    const sameAlphaLock = entry.alphaLock === alphaLock;
    const isPrefixMatch =
      sameAlphaLock &&
      entry.renderedIds.length <= nextIds.length &&
      entry.renderedIds.every((id, idx) => id === nextIds[idx]);

    const getCompositeSample = allLayers
      ? () => this.buildCompositeSampleForBucket(allLayers, layer.id, entry!.canvas, width, height)
      : undefined;

    if (!isPrefixMatch) {
      entry.ctx.clearRect(0, 0, width, height);
      entry.alphaLock = alphaLock;
      for (const s of committedShapes) {
        renderShapeOntoLayer(
          this.brush,
          this.imageElements,
          entry.ctx,
          entry.canvas,
          scratch.strokeCtx,
          scratch.strokeCanvas,
          s,
          width,
          height,
          alphaLock,
          null,
          getCompositeSample,
        );
      }
      entry.renderedIds = nextIds;
      entry.version++;
      if (this.liveSession?.layerId === layer.id) this.liveSession = null;
      return { entry, changed: true, dirtyRect: { x: 0, y: 0, w: width, h: height } };
    }

    if (entry.renderedIds.length < nextIds.length) {
      let dirty: DirtyRect | null = null;
      const startIdx = entry.renderedIds.length;

      // Zero-re-stamp fast commit when the single newly appended shape matches our active live stroke session
      if (
        startIdx === committedShapes.length - 1 &&
        this.liveSession &&
        this.liveSession.layerId === layer.id &&
        this.liveSession.layerVersion === entry.version &&
        this.liveSession.alphaLock === alphaLock &&
        committedShapes[startIdx].id === this.liveSession.shapeId
      ) {
        const committed = committedShapes[startIdx];
        const fullLiveRect = this.updateIncrementalLiveStroke(
          entry,
          scratch.scratchCanvas,
          scratch.scratchCtx,
          scratch.strokeCanvas,
          scratch.strokeCtx,
          committed,
          width,
          height,
          alphaLock,
          getCompositeSample,
          true,
        );
        const blitRect = clampRect(unionRects(this.liveSession.dirtyRect, fullLiveRect), width, height);
        if (blitRect) {
          entry.ctx.clearRect(blitRect.x, blitRect.y, blitRect.w, blitRect.h);
          entry.ctx.drawImage(
            scratch.scratchCanvas,
            blitRect.x,
            blitRect.y,
            blitRect.w,
            blitRect.h,
            blitRect.x,
            blitRect.y,
            blitRect.w,
            blitRect.h,
          );
        }
        this.liveSession = null;
        entry.renderedIds = nextIds;
        entry.version++;
        return { entry, changed: true, dirtyRect: blitRect };
      }

      for (let i = startIdx; i < committedShapes.length; i++) {
        const r = renderShapeOntoLayer(
          this.brush,
          this.imageElements,
          entry.ctx,
          entry.canvas,
          scratch.strokeCtx,
          scratch.strokeCanvas,
          committedShapes[i],
          width,
          height,
          alphaLock,
          null,
          getCompositeSample,
        );
        dirty = unionRects(dirty, r);
      }
      entry.renderedIds = nextIds;
      entry.version++;
      if (this.liveSession?.layerId === layer.id) this.liveSession = null;
      return { entry, changed: true, dirtyRect: dirty };
    }

    return { entry, changed: created, dirtyRect: null };
  }

  /**
   * Synchronizes per-layer offscreen canvases and returns the ordered composite descriptor list.
   * Returns `null` if HTML5 2D Canvas is unavailable (e.g. headless JSDOM).
   */
  syncLayers(
    targetProbeCanvas: HTMLCanvasElement | null,
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    draftsByLayer: ReadonlyMap<string, BoardShape[]>,
    movingLayer: BoardLayer | null,
    resizingPreview: {
      id: string;
      layer: BoardLayer;
      shapes: BoardShape[];
      fromBounds: BoardBox;
      bounds: BoardBox;
    } | null,
    width: number,
    height: number,
    backgroundColor: string,
    transparent: boolean,
  ): SyncLayersResult | null {
    if (targetProbeCanvas && this.unsupportedCanvas.has(targetProbeCanvas)) return null;
    if (typeof document === 'undefined') return null;
    if (targetProbeCanvas) {
      const probe = targetProbeCanvas.getContext('2d');
      if (
        !probe ||
        typeof probe.clearRect !== 'function' ||
        typeof probe.save !== 'function' ||
        typeof probe.createRadialGradient !== 'function'
      ) {
        this.unsupportedCanvas.add(targetProbeCanvas);
        return null;
      }
    }
    const scratch = this.ensureScratch(width, height);
    if (!scratch) return null;

    const activeIds = new Set(layers.map((l) => l.id));
    for (const cachedId of this.layerCache.keys()) {
      if (!activeIds.has(cachedId)) this.layerCache.delete(cachedId);
    }

    const shapesByLayer = new Map<string, BoardShape[]>();
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i];
      if (s.hidden) continue;
      const lid = s.layerId ?? DEFAULT_BOARD_LAYER;
      let arr = shapesByLayer.get(lid);
      if (!arr) {
        arr = [];
        shapesByLayer.set(lid, arr);
      }
      arr.push(s);
    }

    let hasAnyDraft = false;
    for (const arr of draftsByLayer.values()) {
      if (arr.length > 0) {
        hasAnyDraft = true;
        break;
      }
    }
    if (!hasAnyDraft) {
      this.nonIncrementalPrevRect = null;
    }

    const items: LayerCompositeItem[] = [];
    const keyParts: string[] = [`${width}x${height}:${transparent ? 'T' : backgroundColor}`];
    let baseLayerId: string | null = null;
    let anyDirty = false;

    for (const rawLayer of layers) {
      if (rawLayer.hidden || rawLayer.deleted) continue;
      const isResizing = resizingPreview?.id === rawLayer.id;
      const view = isResizing ? resizingPreview!.layer : movingLayer?.id === rawLayer.id ? movingLayer : rawLayer;
      const layerOpacity = Math.max(0, Math.min(100, view.opacity ?? 100)) / 100;
      if (layerOpacity <= 0) continue;

      const committedShapes = shapesByLayer.get(rawLayer.id) ?? [];
      const synced = this.ensureLayerEntry(view, committedShapes, width, height, scratch, isResizing, layers);
      if (!synced) continue;
      const { entry } = synced;
      let dirtyRect = synced.dirtyRect;
      if (synced.changed) anyDirty = true;

      const liveDrafts = isResizing ? [] : (draftsByLayer.get(rawLayer.id) ?? []);
      let sourceCanvas = entry.canvas;
      let itemVersion = entry.version;

      if (liveDrafts.length > 0) {
        const singleDraft = liveDrafts.length === 1 ? liveDrafts[0] : null;
        if (singleDraft) {
          dirtyRect = this.updateIncrementalLiveStroke(
            entry,
            scratch.scratchCanvas,
            scratch.scratchCtx,
            scratch.strokeCanvas,
            scratch.strokeCtx,
            singleDraft,
            width,
            height,
            Boolean(view.alphaLock),
          );
        } else {
          this.liveSession = null;
          scratch.scratchCtx.clearRect(0, 0, width, height);
          scratch.scratchCtx.drawImage(entry.canvas, 0, 0);
          for (const d of liveDrafts) {
            const r = renderShapeOntoLayer(
              this.brush,
              this.imageElements,
              scratch.scratchCtx,
              scratch.scratchCanvas,
              scratch.strokeCtx,
              scratch.strokeCanvas,
              d,
              width,
              height,
              Boolean(view.alphaLock),
            );
            dirtyRect = unionRects(dirtyRect, r);
          }
        }
        sourceCanvas = scratch.scratchCanvas;
        this.scratchVersion++;
        itemVersion = -this.scratchVersion;
        anyDirty = true;
      }

      const isClipped = Boolean(view.clipping) && baseLayerId !== null;
      if (!view.clipping) {
        baseLayerId = rawLayer.id;
      }

      const resizeTransform = isResizing
        ? { from: resizingPreview!.fromBounds, to: resizingPreview!.bounds }
        : undefined;
      const blendMode = view.blendMode ?? 'normal';

      items.push({
        id: rawLayer.id,
        canvas: sourceCanvas,
        version: itemVersion,
        dirtyRect,
        x: isResizing ? 0 : view.x,
        y: isResizing ? 0 : view.y,
        opacity: layerOpacity,
        blendMode,
        clipping: isClipped,
        isBase: !view.clipping,
        baseLayerId: isClipped ? baseLayerId : null,
        ...(resizeTransform ? { resizeTransform } : {}),
      });

      const rtKey = resizeTransform
        ? `@${resizeTransform.from.x},${resizeTransform.from.y},${resizeTransform.from.width},${resizeTransform.from.height}->${resizeTransform.to.x},${resizeTransform.to.y},${resizeTransform.to.width},${resizeTransform.to.height}`
        : '';
      keyParts.push(
        `${rawLayer.id}:${itemVersion}:${isResizing ? 0 : view.x}:${isResizing ? 0 : view.y}:${layerOpacity}:${blendMode}:${isClipped ? baseLayerId : ''}${rtKey}`,
      );
    }

    const compositeKey = keyParts.join('|');
    const changed = anyDirty || compositeKey !== this.lastCompositeKey;
    this.lastCompositeKey = compositeKey;
    this.lastSyncLayers = items;
    return { layers: items, changed, compositeKey };
  }

  /** Returns the raw RGBA pixel buffer of a single layer directly from its cached canvas (for Magic Wand). */
  getLayerPixelData(
    layerId: string,
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    boardWidth: number,
    boardHeight: number,
  ): Uint8ClampedArray | null {
    const scratch = this.ensureScratch(boardWidth, boardHeight);
    if (!scratch) return null;
    const layer = layers.find((l) => l.id === layerId);
    if (!layer) return null;
    const layerShapes = shapes.filter((s) => !s.hidden && (s.layerId ?? DEFAULT_BOARD_LAYER) === layerId);
    const synced = this.ensureLayerEntry(layer, layerShapes, boardWidth, boardHeight, scratch, false, layers);
    if (!synced) return null;
    return synced.entry.ctx.getImageData(0, 0, boardWidth, boardHeight).data;
  }

  /** Returns the composited RGBA pixel buffer across all visible layers (for Magic Wand Sample-All). */
  getCompositePixelData(
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    boardWidth: number,
    boardHeight: number,
  ): Uint8ClampedArray | null {
    const sync = this.syncLayers(null, layers, shapes, new Map(), null, null, boardWidth, boardHeight, '#ffffff', true);
    if (!sync) return null;
    const comp = document.createElement('canvas');
    comp.width = boardWidth;
    comp.height = boardHeight;
    const ctx = comp.getContext('2d');
    if (!ctx) return null;
    for (const item of sync.layers) {
      ctx.save();
      ctx.globalAlpha = item.opacity;
      if (item.blendMode !== 'normal') ctx.globalCompositeOperation = item.blendMode;
      ctx.drawImage(item.canvas, item.x, item.y);
      ctx.restore();
    }
    return ctx.getImageData(0, 0, boardWidth, boardHeight).data;
  }

  /** Renders a crisp thumbnail of a single layer (even if hidden) into an offscreen preview canvas. */
  drawLayerThumbnail(
    layerId: string,
    targetCanvas: HTMLCanvasElement,
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    boardWidth: number,
    boardHeight: number,
  ): boolean {
    const ctx = targetCanvas.getContext('2d');
    if (!ctx || typeof ctx.clearRect !== 'function') return false;
    const scratch = this.ensureScratch(boardWidth, boardHeight);
    if (!scratch) return false;
    const layer = layers.find((l) => l.id === layerId);
    if (!layer) return false;

    const layerShapes = shapes.filter((s) => !s.hidden && (s.layerId ?? DEFAULT_BOARD_LAYER) === layerId);
    const synced = this.ensureLayerEntry(layer, layerShapes, boardWidth, boardHeight, scratch, false, layers);
    if (!synced) return false;

    const tw = targetCanvas.width;
    const th = targetCanvas.height;
    ctx.clearRect(0, 0, tw, th);
    if (!layerShapes.length) return true;

    const bounds = boardLayerBounds(layerShapes, { ...layer, x: 0, y: 0 });
    const srcX = bounds ? Math.max(0, Math.floor(bounds.x - 4)) : 0;
    const srcY = bounds ? Math.max(0, Math.floor(bounds.y - 4)) : 0;
    const srcW = bounds ? Math.max(1, Math.min(boardWidth - srcX, Math.ceil(bounds.width + 8))) : boardWidth;
    const srcH = bounds ? Math.max(1, Math.min(boardHeight - srcY, Math.ceil(bounds.height + 8))) : boardHeight;

    const pad = 4;
    const availW = Math.max(1, tw - pad * 2);
    const availH = Math.max(1, th - pad * 2);
    const scale = Math.min(availW / srcW, availH / srcH);
    const dstW = srcW * scale;
    const dstH = srcH * scale;
    const dstX = (tw - dstW) / 2;
    const dstY = (th - dstH) / 2;

    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(synced.entry.canvas, srcX, srcY, srcW, srcH, dstX, dstY, dstW, dstH);
    ctx.restore();
    return true;
  }

  /** Composites only a tiny (e.g. 9x9) board patch from cached layer canvases for instant eyedropper sampling. */
  sampleCompositePatch(
    centerX: number,
    centerY: number,
    radius: number,
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    draftsByLayer: ReadonlyMap<string, BoardShape[]>,
    movingLayer: BoardLayer | null,
    resizingPreview: {
      id: string;
      layer: BoardLayer;
      shapes: BoardShape[];
      fromBounds: BoardBox;
      bounds: BoardBox;
    } | null,
    boardWidth: number,
    boardHeight: number,
    backgroundColor: string,
    transparent: boolean,
  ): { grid: string[]; centerHex: string; px: number; py: number } | null {
    const sync = this.syncLayers(
      null,
      layers,
      shapes,
      draftsByLayer,
      movingLayer,
      resizingPreview,
      boardWidth,
      boardHeight,
      backgroundColor,
      transparent,
    );
    if (!sync) return null;

    const cx = Math.max(0, Math.min(boardWidth - 1, Math.floor(centerX)));
    const cy = Math.max(0, Math.min(boardHeight - 1, Math.floor(centerY)));
    const sx = Math.max(0, cx - radius);
    const sy = Math.max(0, cy - radius);
    const ex = Math.min(boardWidth, cx + radius + 1);
    const ey = Math.min(boardHeight, cy + radius + 1);
    const sw = Math.max(1, ex - sx);
    const sh = Math.max(1, ey - sy);

    if (!this.sampleCanvas || this.sampleCanvas.width !== sw || this.sampleCanvas.height !== sh) {
      this.sampleCanvas = document.createElement('canvas');
      this.sampleCanvas.width = sw;
      this.sampleCanvas.height = sh;
      this.sampleCtx = this.sampleCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!this.sampleMaskCanvas || this.sampleMaskCanvas.width !== sw || this.sampleMaskCanvas.height !== sh) {
      this.sampleMaskCanvas = document.createElement('canvas');
      this.sampleMaskCanvas.width = sw;
      this.sampleMaskCanvas.height = sh;
      this.sampleMaskCtx = this.sampleMaskCanvas.getContext('2d');
    }
    const ctx = this.sampleCtx;
    const maskCtx = this.sampleMaskCtx;
    if (!ctx || !maskCtx) return null;

    ctx.clearRect(0, 0, sw, sh);
    if (!transparent) {
      ctx.fillStyle = backgroundColor;
      ctx.fillRect(0, 0, sw, sh);
    }

    let baseItem: LayerCompositeItem | null = null;
    for (const item of sync.layers) {
      if (!item.clipping) baseItem = item;
      ctx.save();
      ctx.globalAlpha = item.opacity;
      if (item.blendMode !== 'normal') {
        ctx.globalCompositeOperation = item.blendMode;
      }

      const drawItemInto = (target: CanvasRenderingContext2D) => {
        if (item.resizeTransform) {
          const { from, to } = item.resizeTransform;
          target.drawImage(
            item.canvas,
            from.x - item.x,
            from.y - item.y,
            from.width,
            from.height,
            to.x - sx,
            to.y - sy,
            to.width,
            to.height,
          );
        } else {
          target.drawImage(item.canvas, item.x - sx, item.y - sy);
        }
      };

      if (item.clipping && baseItem) {
        maskCtx.clearRect(0, 0, sw, sh);
        if (baseItem.resizeTransform) {
          const { from, to } = baseItem.resizeTransform;
          maskCtx.drawImage(
            baseItem.canvas,
            from.x - baseItem.x,
            from.y - baseItem.y,
            from.width,
            from.height,
            to.x - sx,
            to.y - sy,
            to.width,
            to.height,
          );
        } else {
          maskCtx.drawImage(baseItem.canvas, baseItem.x - sx, baseItem.y - sy);
        }
        maskCtx.globalCompositeOperation = 'source-in';
        drawItemInto(maskCtx);
        maskCtx.globalCompositeOperation = 'source-over';
        ctx.drawImage(this.sampleMaskCanvas!, 0, 0);
      } else {
        drawItemInto(ctx);
      }
      ctx.restore();
    }

    const img = ctx.getImageData(0, 0, sw, sh).data;
    const size = radius * 2 + 1;
    const grid: string[] = [];
    for (let dy = -radius; dy <= radius; dy++) {
      const y = cy + dy;
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx;
        if (x < 0 || y < 0 || x >= boardWidth || y >= boardHeight) {
          grid.push(transparent ? 'transparent' : backgroundColor);
        } else {
          const idx = ((y - sy) * sw + (x - sx)) * 4;
          const r = img[idx],
            g = img[idx + 1],
            b = img[idx + 2],
            a = img[idx + 3];
          if (a === 0) grid.push(transparent ? 'transparent' : backgroundColor);
          else
            grid.push(
              `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`,
            );
        }
      }
    }
    const centerCell = grid[Math.floor((size * size) / 2)] || (transparent ? '#ffffff' : backgroundColor);
    const centerHex = centerCell === 'transparent' ? (transparent ? '#ffffff' : backgroundColor) : centerCell;
    return { grid, centerHex, px: cx, py: cy };
  }

  getSyncedLayers(): readonly LayerCompositeItem[] {
    return this.lastSyncLayers;
  }

  invalidateComposite(): void {
    this.lastCompositeKey = '';
  }

  /** Renders the complete board scene onto a target 2D canvas (used for WYSIWYG PNG export and direct 2D targets). */
  renderScene(
    targetCanvas: HTMLCanvasElement,
    layers: readonly BoardLayer[],
    shapes: readonly BoardShape[],
    draftsByLayer: ReadonlyMap<string, BoardShape[]>,
    movingLayer: BoardLayer | null,
    resizingPreview: {
      id: string;
      layer: BoardLayer;
      shapes: BoardShape[];
      fromBounds?: BoardBox;
      bounds?: BoardBox;
    } | null,
    width: number,
    height: number,
    backgroundColor: string,
    transparent: boolean,
  ): boolean {
    const normalizedResize =
      resizingPreview && resizingPreview.fromBounds && resizingPreview.bounds
        ? {
            id: resizingPreview.id,
            layer: resizingPreview.layer,
            shapes: resizingPreview.shapes,
            fromBounds: resizingPreview.fromBounds,
            bounds: resizingPreview.bounds,
          }
        : null;
    const sync = this.syncLayers(
      targetCanvas,
      layers,
      shapes,
      draftsByLayer,
      movingLayer,
      normalizedResize,
      width,
      height,
      backgroundColor,
      transparent,
    );
    if (!sync) return false;
    const ctx = targetCanvas.getContext('2d');
    if (!ctx) return false;
    const scratch = this.ensureScratch(width, height);
    if (!scratch) return false;

    ctx.clearRect(0, 0, width, height);
    if (!transparent) {
      ctx.fillStyle = backgroundColor;
      ctx.fillRect(0, 0, width, height);
    }

    let baseItem: LayerCompositeItem | null = null;
    for (const item of sync.layers) {
      if (!item.clipping) baseItem = item;
      ctx.save();
      ctx.globalAlpha = item.opacity;
      if (item.blendMode !== 'normal') {
        ctx.globalCompositeOperation = item.blendMode;
      }
      if (item.clipping && baseItem) {
        scratch.strokeCtx.clearRect(0, 0, width, height);
        scratch.strokeCtx.drawImage(baseItem.canvas, baseItem.x, baseItem.y);
        scratch.strokeCtx.globalCompositeOperation = 'source-in';
        scratch.strokeCtx.drawImage(item.canvas, item.x, item.y);
        scratch.strokeCtx.globalCompositeOperation = 'source-over';
        ctx.drawImage(scratch.strokeCanvas, 0, 0);
      } else if (item.resizeTransform) {
        const { from, to } = item.resizeTransform;
        ctx.drawImage(
          item.canvas,
          from.x - item.x,
          from.y - item.y,
          from.width,
          from.height,
          to.x,
          to.y,
          to.width,
          to.height,
        );
      } else {
        ctx.drawImage(item.canvas, item.x, item.y);
      }
      ctx.restore();
    }
    return true;
  }
}
