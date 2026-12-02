import { brushHitPoints, brushProfile, type BoardPoint, type BoardShape } from './whiteboard_scene';
import { BrushTipLibrary } from './whiteboard_brushes';
import {
  applyClipPolygon,
  clampRect,
  copyPatchClamped,
  unionRects,
  type DirtyRect,
} from './whiteboard_canvas_geometry';

/**
 * Brush dabs on 2D canvases: stamped tips (pen, pencil, brush, airbrush, watercolor, marker,
 * eraser), pixel cells, smudge and blur, each resumable from a residual so live strokes can
 * continue where the previous frame stopped. Owns the brush tips and reusable patch buffers.
 */
export class WhiteboardBrushEngine {
  readonly tipLib = new BrushTipLibrary();
  private tipCanvas: HTMLCanvasElement | null = null;
  private tipCtx: CanvasRenderingContext2D | null = null;
  private workCanvas: HTMLCanvasElement | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private pickupCanvas: HTMLCanvasElement | null = null;
  private pickupCtx: CanvasRenderingContext2D | null = null;
  private blurSrcCanvas: HTMLCanvasElement | null = null;
  private blurSrcCtx: CanvasRenderingContext2D | null = null;
  private blurDstCanvas: HTMLCanvasElement | null = null;
  private blurDstCtx: CanvasRenderingContext2D | null = null;

  ensureTipBuffer(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
    if (typeof document === 'undefined') return null;
    if (!this.tipCanvas || this.tipCanvas.width !== width || this.tipCanvas.height !== height) {
      this.tipCanvas = document.createElement('canvas');
      this.tipCanvas.width = width;
      this.tipCanvas.height = height;
      this.tipCtx = this.tipCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!this.tipCtx || typeof this.tipCtx.drawImage !== 'function') return null;
    return { canvas: this.tipCanvas, ctx: this.tipCtx };
  }

  ensureWorkPatch(diam: number): {
    workCanvas: HTMLCanvasElement;
    workCtx: CanvasRenderingContext2D;
    pickupCanvas: HTMLCanvasElement;
    pickupCtx: CanvasRenderingContext2D;
  } | null {
    if (typeof document === 'undefined') return null;
    if (!this.workCanvas || this.workCanvas.width !== diam || this.workCanvas.height !== diam) {
      this.workCanvas = document.createElement('canvas');
      this.workCanvas.width = diam;
      this.workCanvas.height = diam;
      this.workCtx = this.workCanvas.getContext('2d');
    }
    if (!this.pickupCanvas || this.pickupCanvas.width !== diam || this.pickupCanvas.height !== diam) {
      this.pickupCanvas = document.createElement('canvas');
      this.pickupCanvas.width = diam;
      this.pickupCanvas.height = diam;
      this.pickupCtx = this.pickupCanvas.getContext('2d');
    }
    if (!this.workCtx || !this.pickupCtx) return null;
    return {
      workCanvas: this.workCanvas,
      workCtx: this.workCtx,
      pickupCanvas: this.pickupCanvas,
      pickupCtx: this.pickupCtx,
    };
  }

  ensureBlurPatch(patchSize: number): {
    srcCanvas: HTMLCanvasElement;
    srcCtx: CanvasRenderingContext2D;
    dstCanvas: HTMLCanvasElement;
    dstCtx: CanvasRenderingContext2D;
  } | null {
    if (typeof document === 'undefined') return null;
    if (!this.blurSrcCanvas || this.blurSrcCanvas.width !== patchSize || this.blurSrcCanvas.height !== patchSize) {
      this.blurSrcCanvas = document.createElement('canvas');
      this.blurSrcCanvas.width = patchSize;
      this.blurSrcCanvas.height = patchSize;
      this.blurSrcCtx = this.blurSrcCanvas.getContext('2d');
    }
    if (!this.blurDstCanvas || this.blurDstCanvas.width !== patchSize || this.blurDstCanvas.height !== patchSize) {
      this.blurDstCanvas = document.createElement('canvas');
      this.blurDstCanvas.width = patchSize;
      this.blurDstCanvas.height = patchSize;
      this.blurDstCtx = this.blurDstCanvas.getContext('2d');
    }
    if (!this.blurSrcCtx || !this.blurDstCtx) return null;
    return {
      srcCanvas: this.blurSrcCanvas,
      srcCtx: this.blurSrcCtx,
      dstCanvas: this.blurDstCanvas,
      dstCtx: this.blurDstCtx,
    };
  }

  stepPixelSegment(
    ctx: CanvasRenderingContext2D,
    pts: readonly BoardPoint[],
    cell: number,
    prevCell: { gx: number; gy: number } | null,
  ): { bounds: DirtyRect | null; lastCell: { gx: number; gy: number } | null } {
    if (!pts.length) return { bounds: null, lastCell: prevCell };
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    const visited = new Set<number>();
    const fillCell = (gx: number, gy: number) => {
      const key = (gy + 16384) * 32768 + (gx + 16384);
      if (visited.has(key)) return;
      visited.add(key);
      const rx = gx * cell - Math.floor(cell / 2);
      const ry = gy * cell - Math.floor(cell / 2);
      ctx.fillRect(rx, ry, cell, cell);
      if (rx < minX) minX = rx;
      if (ry < minY) minY = ry;
      if (rx + cell > maxX) maxX = rx + cell;
      if (ry + cell > maxY) maxY = ry + cell;
    };

    let gx0 = prevCell ? prevCell.gx : Math.round(pts[0].x / cell);
    let gy0 = prevCell ? prevCell.gy : Math.round(pts[0].y / cell);
    if (!prevCell) fillCell(gx0, gy0);

    const startI = prevCell ? 0 : 1;
    for (let i = startI; i < pts.length; i++) {
      const gx1 = Math.round(pts[i].x / cell);
      const gy1 = Math.round(pts[i].y / cell);
      const dx = Math.abs(gx1 - gx0),
        stepX = gx0 < gx1 ? 1 : -1;
      const dy = -Math.abs(gy1 - gy0),
        stepY = gy0 < gy1 ? 1 : -1;
      let err = dx + dy;
      while (true) {
        fillCell(gx0, gy0);
        if (gx0 === gx1 && gy0 === gy1) break;
        const e2 = 2 * err;
        if (e2 >= dy) {
          err += dy;
          gx0 += stepX;
        }
        if (e2 <= dx) {
          err += dx;
          gy0 += stepY;
        }
      }
    }
    ctx.restore();
    const bounds =
      maxX >= minX
        ? clampRect(
            { x: minX - 1, y: minY - 1, w: maxX - minX + 2, h: maxY - minY + 2 },
            ctx.canvas.width,
            ctx.canvas.height,
          )
        : null;
    return { bounds, lastCell: { gx: gx0, gy: gy0 } };
  }

  stepSmudgeSegment(
    targetCtx: CanvasRenderingContext2D,
    targetCanvas: HTMLCanvasElement,
    carryCanvas: HTMLCanvasElement,
    interp: readonly BoardPoint[],
    s: BoardShape,
    rad: number,
    diam: number,
    stepDist: number,
    pickupWeight: number,
    depositAlpha: number,
    softMask: HTMLCanvasElement,
    alphaLock: boolean,
    tx: number,
    ty: number,
    sx: number,
    sy: number,
    initialResidual = 0,
    initializeCarry = true,
  ): { bounds: DirtyRect | null; residual: number } {
    if (!interp.length) return { bounds: null, residual: initialResidual };
    const carryCtx = carryCanvas.getContext('2d');
    const patches = this.ensureWorkPatch(diam);
    if (!carryCtx || !patches) return { bounds: null, residual: initialResidual };
    const { workCanvas, workCtx, pickupCanvas, pickupCtx } = patches;

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    if (initializeCarry) {
      copyPatchClamped(targetCanvas, interp[0].x, interp[0].y, diam, carryCtx);
    }

    targetCtx.save();
    applyClipPolygon(targetCtx, s.clipPolygon, tx, ty, sx, sy);
    if (alphaLock) {
      targetCtx.globalCompositeOperation = 'source-atop';
    }

    const applyDab = (nx: number, ny: number) => {
      // 1. Sample underlying canvas at (nx, ny) into pickupCanvas and blend into carryCanvas
      copyPatchClamped(targetCanvas, nx, ny, diam, pickupCtx);
      carryCtx.save();
      carryCtx.globalCompositeOperation = 'destination-out';
      carryCtx.globalAlpha = pickupWeight * 0.25;
      carryCtx.fillRect(0, 0, diam, diam);
      carryCtx.globalCompositeOperation = 'source-over';
      carryCtx.globalAlpha = pickupWeight;
      carryCtx.drawImage(pickupCanvas, 0, 0);
      carryCtx.restore();

      // 2. Apply smooth radial feather mask (zero hard circle edges)
      workCtx.clearRect(0, 0, diam, diam);
      workCtx.globalCompositeOperation = 'source-over';
      workCtx.drawImage(carryCanvas, 0, 0);
      workCtx.globalCompositeOperation = 'destination-in';
      workCtx.drawImage(softMask, 0, 0, diam, diam);
      workCtx.globalCompositeOperation = 'source-over';

      // 3. Deposit smudged paint smoothly onto target layer
      targetCtx.globalAlpha = depositAlpha;
      targetCtx.drawImage(workCanvas, nx - rad, ny - rad);

      if (nx - rad < minX) minX = nx - rad;
      if (ny - rad < minY) minY = ny - rad;
      if (nx + rad > maxX) maxX = nx + rad;
      if (ny + rad > maxY) maxY = ny + rad;
    };

    let residual = initialResidual;
    for (let i = 1; i < interp.length; i++) {
      const a = interp[i - 1],
        b = interp[i];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < 1e-4) continue;
      let d = stepDist - residual;
      while (d <= segLen) {
        const t = d / segLen;
        applyDab(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
        d += stepDist;
      }
      residual = segLen - (d - stepDist);
    }

    targetCtx.restore();
    const bounds =
      maxX >= minX
        ? clampRect(
            { x: minX - 2, y: minY - 2, w: maxX - minX + 4, h: maxY - minY + 4 },
            targetCanvas.width,
            targetCanvas.height,
          )
        : null;
    return { bounds, residual };
  }

  stepBlurSegment(
    targetCtx: CanvasRenderingContext2D,
    targetCanvas: HTMLCanvasElement,
    interp: readonly BoardPoint[],
    s: BoardShape,
    rad: number,
    diam: number,
    blurPx: number,
    pad: number,
    stepDist: number,
    dabAlpha: number,
    softMask: HTMLCanvasElement,
    alphaLock: boolean,
    tx: number,
    ty: number,
    sx: number,
    sy: number,
    initialResidual = 0,
    stampStart = true,
  ): { bounds: DirtyRect | null; residual: number } {
    if (!interp.length) return { bounds: null, residual: initialResidual };
    const patchSize = diam + pad * 2;
    const blurBuf = this.ensureBlurPatch(patchSize);
    const workBuf = this.ensureWorkPatch(diam);
    if (!blurBuf || !workBuf) return { bounds: null, residual: initialResidual };
    const { srcCanvas, srcCtx, dstCanvas, dstCtx } = blurBuf;
    const { workCanvas, workCtx } = workBuf;

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    targetCtx.save();
    applyClipPolygon(targetCtx, s.clipPolygon, tx, ty, sx, sy);
    if (alphaLock) {
      targetCtx.globalCompositeOperation = 'source-atop';
    }

    const applyDab = (nx: number, ny: number) => {
      copyPatchClamped(targetCanvas, nx, ny, patchSize, srcCtx);
      dstCtx.clearRect(0, 0, patchSize, patchSize);
      dstCtx.save();
      dstCtx.filter = `blur(${blurPx}px)`;
      dstCtx.drawImage(srcCanvas, 0, 0);
      dstCtx.restore();

      workCtx.clearRect(0, 0, diam, diam);
      workCtx.globalCompositeOperation = 'source-over';
      workCtx.drawImage(dstCanvas, pad, pad, diam, diam, 0, 0, diam, diam);
      workCtx.globalCompositeOperation = 'destination-in';
      workCtx.drawImage(softMask, 0, 0, diam, diam);
      workCtx.globalCompositeOperation = 'source-over';

      targetCtx.globalAlpha = dabAlpha;
      targetCtx.drawImage(workCanvas, nx - rad, ny - rad);

      if (nx - rad < minX) minX = nx - rad;
      if (ny - rad < minY) minY = ny - rad;
      if (nx + rad > maxX) maxX = nx + rad;
      if (ny + rad > maxY) maxY = ny + rad;
    };

    if (stampStart) {
      applyDab(interp[0].x, interp[0].y);
    }
    let residual = initialResidual;
    for (let i = 1; i < interp.length; i++) {
      const a = interp[i - 1],
        b = interp[i];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < 1e-4) continue;
      let d = stepDist - residual;
      while (d <= segLen) {
        const t = d / segLen;
        applyDab(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
        d += stepDist;
      }
      residual = segLen - (d - stepDist);
    }

    targetCtx.restore();
    const bounds =
      maxX >= minX
        ? clampRect(
            { x: minX - 2, y: minY - 2, w: maxX - minX + 4, h: maxY - minY + 4 },
            targetCanvas.width,
            targetCanvas.height,
          )
        : null;
    return { bounds, residual };
  }

  stampInterpolatedList(
    ctx: CanvasRenderingContext2D,
    interp: BoardPoint[],
    s: BoardShape,
    tip: HTMLCanvasElement,
    profile: ReturnType<typeof brushProfile>,
    hasPressure: boolean,
    scaleAvg: number,
    dabAlphaBase: number,
    initialResidual = 0,
    stampStart = true,
    initialDabCount = 0,
    initialArcLen = 0,
  ): { bounds: DirtyRect | null; residual: number; dabCount: number; arcLen: number } {
    if (!interp.length)
      return { bounds: null, residual: initialResidual, dabCount: initialDabCount, arcLen: initialArcLen };
    const baseRadius = Math.max(0.75, profile.base * scaleAvg);
    const defaultSpacing =
      s.brushType === 'pen'
        ? 0.06
        : s.brushType === 'marker'
          ? 0.07
          : s.brushType === 'brush'
            ? 0.09
            : s.brushType === 'airbrush'
              ? 0.1
              : s.brushType === 'watercolor'
                ? 0.12
                : s.brushType === 'pencil'
                  ? 0.1
                  : 0.12;
    const spacingRatio = s.spacing !== undefined ? Math.max(0.04, Math.min(0.45, s.spacing / 100)) : defaultSpacing;
    const stepDist = Math.max(0.55, baseRadius * 2 * spacingRatio);
    const isBristleBrush = s.brushType === 'brush';
    const hasJitterRot = s.brushType === 'pencil' || s.brushType === 'watercolor';
    const isTaperedPen = s.brushType === 'pen' && !hasPressure;
    const taperStartDist = Math.min(18, Math.max(6, baseRadius * 2.4));

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    let dabCount = initialDabCount;
    let arcLen = initialArcLen;

    const stampDab = (x: number, y: number, p: number, angle: number, curArc: number) => {
      const pVal = Math.max(0.05, Math.min(1, p));
      let pScale =
        hasPressure && s.pressureSize !== false
          ? profile.min + (profile.max - profile.min) * Math.pow(pVal, profile.exp)
          : 1;
      if (isTaperedPen && curArc < taperStartDist) {
        pScale *= 0.48 + 0.52 * Math.sin((curArc / taperStartDist) * (Math.PI / 2));
      }
      const r = Math.max(0.6, baseRadius * pScale * (s.brushType === 'airbrush' ? 1.35 : 1));
      const alpha = dabAlphaBase * (hasPressure && s.pressureOpacity !== false ? Math.pow(pVal, 0.85) : 1);
      ctx.globalAlpha = Math.max(0.02, Math.min(1, alpha));

      if (isBristleBrush) {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.drawImage(tip, -r, -r, r * 2, r * 2);
        ctx.restore();
      } else if (hasJitterRot) {
        const jitter = ((dabCount * 2654435761) & 1023) * 0.00613592;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(jitter);
        ctx.drawImage(tip, -r, -r, r * 2, r * 2);
        ctx.restore();
      } else {
        ctx.drawImage(tip, x - r, y - r, r * 2, r * 2);
      }
      dabCount++;
      if (x - r < minX) minX = x - r;
      if (y - r < minY) minY = y - r;
      if (x + r > maxX) maxX = x + r;
      if (y + r > maxY) maxY = y + r;
    };

    if (stampStart) {
      const initAngle = interp.length > 1 ? Math.atan2(interp[1].y - interp[0].y, interp[1].x - interp[0].x) : 0;
      stampDab(interp[0].x, interp[0].y, interp[0].p ?? 0.5, initAngle, arcLen);
    }

    let residual = initialResidual;
    for (let i = 1; i < interp.length; i++) {
      const a = interp[i - 1],
        b = interp[i];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const segLen = Math.hypot(dx, dy);
      if (segLen < 1e-4) continue;
      const angle = Math.atan2(dy, dx);
      let d = stepDist - residual;
      while (d <= segLen) {
        const t = d / segLen;
        stampDab(a.x + dx * t, a.y + dy * t, (a.p ?? 0.5) + ((b.p ?? 0.5) - (a.p ?? 0.5)) * t, angle, arcLen + d);
        d += stepDist;
      }
      arcLen += segLen;
      residual = segLen - (d - stepDist);
    }

    if (maxX < minX || maxY < minY) return { bounds: null, residual, dabCount, arcLen };
    const pad = s.brushType === 'watercolor' ? 4 : 2;
    const bounds = clampRect(
      { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 },
      ctx.canvas.width,
      ctx.canvas.height,
    );
    return { bounds, residual, dabCount, arcLen };
  }

  stampStrokeLists(
    ctx: CanvasRenderingContext2D,
    symmetryLists: BoardPoint[][],
    s: BoardShape,
    tip: HTMLCanvasElement,
    profile: ReturnType<typeof brushProfile>,
    hasPressure: boolean,
    scaleAvg: number,
    dabAlphaBase: number,
  ): DirtyRect | null {
    let union: DirtyRect | null = null;
    for (const pts of symmetryLists) {
      const interp = brushHitPoints({ ...s, points: pts });
      const { bounds } = this.stampInterpolatedList(
        ctx,
        interp,
        s,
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
      union = unionRects(union, bounds);
    }
    return union;
  }
}
