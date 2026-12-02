import {
  brushHitPoints,
  brushProfile,
  expandSymmetryPointLists,
  shapeOpacity,
  type BoardShape,
} from './whiteboard_scene';
import { computeFloodMask, parseHexRgb, polygonToMask } from './whiteboard_raster';
import { applySurfaceTransfer } from './whiteboard_brushes';
import { applyClipPolygon, clampRect, unionRects, type DirtyRect } from './whiteboard_canvas_geometry';
import type { WhiteboardBrushEngine } from './whiteboard_brush_engine';

/**
 * Draws one finished shape onto a layer canvas: clear, bucket fill (flood fill against real
 * pixels), gradient, text, image, geometric shapes, and every brush through the engine.
 * Returns the changed rectangle, or null when nothing was drawn.
 */
export function renderShapeOntoLayer(
  engine: WhiteboardBrushEngine,
  images: ReadonlyMap<string, HTMLImageElement>,
  layerCtx: CanvasRenderingContext2D,
  layerCanvas: HTMLCanvasElement,
  strokeCtx: CanvasRenderingContext2D,
  strokeCanvas: HTMLCanvasElement,
  s: BoardShape,
  width: number,
  height: number,
  alphaLock: boolean,
  clearStrokeRect?: DirtyRect | null,
  getCompositeSample?: () => Uint8ClampedArray | null,
): DirtyRect | null {
  if (s.hidden) return null;
  const opacity = shapeOpacity(s);
  const sx = s.scaleX ?? 1,
    sy = s.scaleY ?? 1;
  const tx = s.x ?? 0,
    ty = s.y ?? 0;

  if (s.tool === 'clear') {
    layerCtx.save();
    applyClipPolygon(layerCtx, s.clipPolygon, tx, ty, sx, sy);
    layerCtx.globalCompositeOperation = 'destination-out';
    layerCtx.fillStyle = '#000000';
    if (s.clipPolygon?.length) {
      layerCtx.fill('evenodd');
    } else {
      layerCtx.clearRect(0, 0, width, height);
    }
    layerCtx.restore();
    return { x: 0, y: 0, w: width, h: height };
  }

  const [a, b = a] = s.points;

  if (s.tool === 'bucket') {
    // Fill Selection button (has clipPolygon and no fillTolerance) or explicit 2-point rect bucket
    if (s.fillTolerance === undefined && s.clipPolygon?.length) {
      layerCtx.save();
      if (alphaLock) layerCtx.globalCompositeOperation = 'source-atop';
      layerCtx.globalAlpha = opacity;
      layerCtx.fillStyle = s.color;
      layerCtx.beginPath();
      s.clipPolygon.forEach((p, idx) => {
        const px = tx + p.x * sx,
          py = ty + p.y * sy;
        if (idx === 0) layerCtx.moveTo(px, py);
        else layerCtx.lineTo(px, py);
      });
      layerCtx.closePath();
      layerCtx.fill('evenodd');
      layerCtx.restore();
      return { x: 0, y: 0, w: width, h: height };
    }
    if (s.points.length === 2 && !s.clipPolygon?.length) {
      layerCtx.save();
      if (alphaLock) layerCtx.globalCompositeOperation = 'source-atop';
      layerCtx.globalAlpha = opacity;
      layerCtx.fillStyle = s.color;
      const x0 = tx + Math.min(a.x, b.x) * sx;
      const y0 = ty + Math.min(a.y, b.y) * sy;
      layerCtx.fillRect(x0, y0, Math.abs(b.x - a.x) * sx, Math.abs(b.y - a.y) * sy);
      layerCtx.restore();
      return clampRect(
        { x: x0 - 1, y: y0 - 1, w: Math.abs(b.x - a.x) * sx + 2, h: Math.abs(b.y - a.y) * sy + 2 },
        width,
        height,
      );
    }

    // True pixel flood fill against real rendered pixels (supports active selection clipPolygon & fillSample='all')
    try {
      const imgData = layerCtx.getImageData(0, 0, width, height);
      const sampleData =
        s.fillSample === 'all' && getCompositeSample ? (getCompositeSample() ?? imgData.data) : imgData.data;
      const clipMask = s.clipPolygon?.length
        ? polygonToMask(
            s.clipPolygon.map((p) => ({ x: tx + p.x * sx, y: ty + p.y * sy })),
            width,
            height,
          )
        : null;
      const seedX = tx + a.x * sx;
      const seedY = ty + a.y * sy;
      const mask = computeFloodMask(
        sampleData,
        width,
        height,
        seedX,
        seedY,
        s.fillTolerance ?? 32,
        s.fillContiguous !== false,
        s.fillExpand ?? 0,
        clipMask,
      );
      const [cr, cg, cb] = parseHexRgb(s.color);
      const antiAlias = s.fillAntiAlias !== false;
      const data = imgData.data;
      let minX = width,
        minY = height,
        maxX = -1,
        maxY = -1;
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const i = row + x;
          let m = mask[i];
          if (m === 0 && antiAlias) {
            let neighbors = 0;
            if (x > 0 && mask[i - 1] > 0) neighbors++;
            if (x < width - 1 && mask[i + 1] > 0) neighbors++;
            if (y > 0 && mask[i - width] > 0) neighbors++;
            if (y < height - 1 && mask[i + width] > 0) neighbors++;
            if (neighbors >= 2 && (!clipMask || clipMask[i] > 0)) {
              m = neighbors * 52;
            }
          }
          if (m > 0) {
            const idx4 = i * 4;
            if (alphaLock && data[idx4 + 3] === 0) continue;
            const sA = opacity * (m / 255);
            if (alphaLock) {
              data[idx4] = Math.round(data[idx4] * (1 - sA) + cr * sA);
              data[idx4 + 1] = Math.round(data[idx4 + 1] * (1 - sA) + cg * sA);
              data[idx4 + 2] = Math.round(data[idx4 + 2] * (1 - sA) + cb * sA);
            } else {
              const dA = data[idx4 + 3] / 255;
              const outA = sA + dA * (1 - sA);
              if (outA > 0) {
                data[idx4] = Math.round((cr * sA + data[idx4] * dA * (1 - sA)) / outA);
                data[idx4 + 1] = Math.round((cg * sA + data[idx4 + 1] * dA * (1 - sA)) / outA);
                data[idx4 + 2] = Math.round((cb * sA + data[idx4 + 2] * dA * (1 - sA)) / outA);
                data[idx4 + 3] = Math.round(outA * 255);
              }
            }
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      layerCtx.putImageData(imgData, 0, 0);
      return maxX >= minX ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null;
    } catch {
      layerCtx.save();
      layerCtx.globalAlpha = opacity;
      layerCtx.fillStyle = s.color;
      layerCtx.fillRect(0, 0, width, height);
      layerCtx.restore();
      return { x: 0, y: 0, w: width, h: height };
    }
  }

  layerCtx.save();
  applyClipPolygon(layerCtx, s.clipPolygon, tx, ty, sx, sy);
  if (alphaLock) {
    layerCtx.globalCompositeOperation = 'source-atop';
  }

  if (s.tool === 'gradient') {
    const ax = tx + a.x * sx,
      ay = ty + a.y * sy;
    const bx = tx + b.x * sx,
      by = ty + b.y * sy;
    const grad =
      s.gradientType === 'radial'
        ? layerCtx.createRadialGradient(ax, ay, 0, ax, ay, Math.max(1, Math.hypot(bx - ax, by - ay)))
        : layerCtx.createLinearGradient(ax, ay, bx, by);
    grad.addColorStop(0, s.color);
    if (s.gradientTransparent) {
      const [r, g, bl] = parseHexRgb(s.color);
      grad.addColorStop(1, `rgba(${r}, ${g}, ${bl}, 0)`);
    } else {
      grad.addColorStop(1, s.secondaryColor ?? '#ffffff');
    }
    layerCtx.globalAlpha = opacity;
    layerCtx.fillStyle = grad;
    layerCtx.fillRect(0, 0, width, height);
    layerCtx.restore();
    return { x: 0, y: 0, w: width, h: height };
  }

  if (s.tool === 'text' && s.text) {
    const fontSize = Math.max(8, Math.round((s.fontSize ?? Math.max(14, s.width * 2)) * ((sx + sy) / 2)));
    layerCtx.globalAlpha = opacity;
    layerCtx.fillStyle = s.color;
    layerCtx.font = `${s.fontItalic ? 'italic ' : ''}${s.fontBold ? 'bold ' : ''}${fontSize}px sans-serif`;
    const lines = s.text.split('\n');
    let maxChars = 1;
    lines.forEach((line, idx) => {
      if (line.length > maxChars) maxChars = line.length;
      layerCtx.fillText(line, tx + a.x * sx, ty + a.y * sy + (idx === 0 ? fontSize : fontSize + idx * fontSize * 1.25));
    });
    layerCtx.restore();
    return clampRect(
      {
        x: tx + a.x * sx - 4,
        y: ty + a.y * sy - 4,
        w: maxChars * fontSize * 0.8 + 16,
        h: lines.length * fontSize * 1.4 + 16,
      },
      width,
      height,
    );
  }

  if (s.tool === 'image' && s.imageHash) {
    const img = images.get(s.imageHash);
    if (img && img.complete && (img.naturalWidth > 0 || img.width > 0)) {
      const x0 = tx + Math.min(a.x, b.x) * sx;
      const y0 = ty + Math.min(a.y, b.y) * sy;
      const w = Math.abs(b.x - a.x) * sx;
      const h = Math.abs(b.y - a.y) * sy;
      layerCtx.save();
      layerCtx.globalAlpha = opacity;
      if (s.flipX || s.flipY) {
        layerCtx.translate(x0 + w / 2, y0 + h / 2);
        layerCtx.scale(s.flipX ? -1 : 1, s.flipY ? -1 : 1);
        layerCtx.drawImage(img, -w / 2, -h / 2, w, h);
      } else {
        layerCtx.drawImage(img, x0, y0, w, h);
      }
      layerCtx.restore();
      layerCtx.restore();
      return clampRect({ x: x0 - 2, y: y0 - 2, w: w + 4, h: h + 4 }, width, height);
    }
    layerCtx.restore();
    return null;
  }

  if (s.tool === 'rectangle' || s.tool === 'ellipse' || s.tool === 'line') {
    const ax = tx + a.x * sx,
      ay = ty + a.y * sy;
    const bx = tx + b.x * sx,
      by = ty + b.y * sy;
    const lw = Math.max(1, s.width * ((sx + sy) / 2));
    layerCtx.globalAlpha = opacity;
    layerCtx.strokeStyle = s.color;
    layerCtx.fillStyle = s.color;
    layerCtx.lineWidth = lw;
    layerCtx.lineCap = 'round';
    layerCtx.lineJoin = 'round';
    layerCtx.beginPath();
    if (s.tool === 'line') {
      layerCtx.moveTo(ax, ay);
      layerCtx.lineTo(bx, by);
      layerCtx.stroke();
    } else if (s.tool === 'rectangle') {
      const rx = Math.min(ax, bx),
        ry = Math.min(ay, by);
      const rw = Math.abs(bx - ax),
        rh = Math.abs(by - ay);
      if (s.filled) layerCtx.fillRect(rx, ry, rw, rh);
      layerCtx.strokeRect(rx, ry, rw, rh);
    } else {
      const cx = (ax + bx) / 2,
        cy = (ay + by) / 2;
      const rx = Math.abs(bx - ax) / 2,
        ry = Math.abs(by - ay) / 2;
      layerCtx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (s.filled) layerCtx.fill();
      layerCtx.stroke();
    }
    layerCtx.restore();
    const pad = lw / 2 + 3;
    const x0 = Math.min(ax, bx) - pad;
    const y0 = Math.min(ay, by) - pad;
    return clampRect({ x: x0, y: y0, w: Math.abs(bx - ax) + pad * 2, h: Math.abs(by - ay) + pad * 2 }, width, height);
  }

  layerCtx.restore();

  // Brush & Eraser rendering on pixel canvas
  const mappedPoints = s.points.map((p) => ({
    x: tx + p.x * sx,
    y: ty + p.y * sy,
    ...(p.p !== undefined ? { p: p.p } : {}),
  }));
  const symmetryLists = expandSymmetryPointLists(mappedPoints, s.symmetry, width / 2, height / 2);
  const hasPressure = s.points.some((p) => p.p !== undefined);
  const profile = brushProfile(s, hasPressure);
  const scaleAvg = (sx + sy) / 2;

  if (s.tool === 'eraser') {
    const hardness01 = Math.max(0.05, Math.min(1, (s.hardness ?? 85) / 100));
    const tip = engine.tipLib.getTip('#000000', hardness01, 'pen');
    if (clearStrokeRect) {
      strokeCtx.clearRect(clearStrokeRect.x, clearStrokeRect.y, clearStrokeRect.w, clearStrokeRect.h);
    } else {
      strokeCtx.clearRect(0, 0, width, height);
    }
    const bounds = engine.stampStrokeLists(strokeCtx, symmetryLists, s, tip, profile, hasPressure, scaleAvg, 1);
    if (bounds) {
      layerCtx.save();
      applyClipPolygon(layerCtx, s.clipPolygon, tx, ty, sx, sy);
      layerCtx.globalCompositeOperation = 'destination-out';
      layerCtx.globalAlpha = opacity;
      layerCtx.drawImage(strokeCanvas, bounds.x, bounds.y, bounds.w, bounds.h, bounds.x, bounds.y, bounds.w, bounds.h);
      layerCtx.restore();
    }
    return bounds;
  }

  if (s.brushType === 'pixel') {
    const cell = Math.max(1, Math.round(s.width * scaleAvg));
    layerCtx.save();
    applyClipPolygon(layerCtx, s.clipPolygon, tx, ty, sx, sy);
    if (alphaLock) layerCtx.globalCompositeOperation = 'source-atop';
    layerCtx.globalAlpha = opacity;
    layerCtx.fillStyle = s.color;
    let union: DirtyRect | null = null;
    for (const pts of symmetryLists) {
      const { bounds } = engine.stepPixelSegment(layerCtx, pts, cell, null);
      union = unionRects(union, bounds);
    }
    layerCtx.restore();
    return union;
  }

  if (s.brushType === 'smudge') {
    const rad = Math.max(2, s.width * 0.55 * scaleAvg);
    const diam = Math.max(4, Math.ceil(rad * 2));
    const stepDist = Math.max(1.2, rad * 0.22);
    const hardness01 = Math.max(0.05, Math.min(1, (s.hardness ?? 30) / 100));
    const flow01 = Math.max(0.05, Math.min(1, (s.flow ?? 68) / 100));
    const carryWeight = 0.4 + 0.52 * flow01;
    const pickupWeight = 1 - carryWeight;
    const depositAlpha = Math.max(0.08, Math.min(0.95, opacity * (0.35 + 0.65 * flow01)));
    const softMask = engine.tipLib.getSoftMaskTip(hardness01);
    let union: DirtyRect | null = null;
    for (const pts of symmetryLists) {
      const interp = brushHitPoints({ ...s, points: pts });
      const carry = document.createElement('canvas');
      carry.width = diam;
      carry.height = diam;
      const { bounds } = engine.stepSmudgeSegment(
        layerCtx,
        layerCanvas,
        carry,
        interp,
        s,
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
        0,
        true,
      );
      union = unionRects(union, bounds);
    }
    return union;
  }

  if (s.brushType === 'blur') {
    const rad = Math.max(3, s.width * 0.6 * scaleAvg);
    const diam = Math.max(6, Math.ceil(rad * 2));
    const hardness01 = Math.max(0.05, Math.min(1, (s.hardness ?? 25) / 100));
    const flow01 = Math.max(0.05, Math.min(1, (s.flow ?? 60) / 100));
    const blurPx = Math.max(1.5, Math.min(18, rad * 0.38 * (0.4 + 0.6 * flow01)));
    const pad = Math.ceil(blurPx * 2.5) + 2;
    const stepDist = Math.max(2, rad * 0.32);
    const dabAlpha = Math.max(0.1, Math.min(0.9, opacity * flow01 * 0.72));
    const softMask = engine.tipLib.getSoftMaskTip(hardness01);
    let union: DirtyRect | null = null;
    for (const pts of symmetryLists) {
      const interp = brushHitPoints({ ...s, points: pts });
      const { bounds } = engine.stepBlurSegment(
        layerCtx,
        layerCanvas,
        interp,
        s,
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
      union = unionRects(union, bounds);
    }
    return union;
  }

  // Stamp-based brushes (Pencil, Pen, Brush, Airbrush, Watercolor, Marker)
  const hardness01 = Math.max(0, Math.min(1, (s.hardness ?? profile.defaultHardness) / 100));
  const flow01 = Math.max(0.02, Math.min(1, (s.flow ?? profile.defaultFlow) / 100));
  const tipColor = s.brushType === 'pencil' || s.brushType === 'watercolor' ? '#000000' : s.color;
  const tip = engine.tipLib.getTip(tipColor, hardness01, s.brushType);

  if (clearStrokeRect) {
    strokeCtx.clearRect(clearStrokeRect.x, clearStrokeRect.y, clearStrokeRect.w, clearStrokeRect.h);
  } else {
    strokeCtx.clearRect(0, 0, width, height);
  }
  const dabAlphaBase =
    s.brushType === 'airbrush'
      ? flow01 * 0.34
      : s.brushType === 'watercolor'
        ? flow01 * 0.55
        : s.brushType === 'pencil'
          ? flow01 * 0.78
          : flow01;

  const bounds = engine.stampStrokeLists(
    strokeCtx,
    symmetryLists,
    s,
    tip,
    profile,
    hasPressure,
    scaleAvg,
    dabAlphaBase,
  );

  if (bounds) {
    applySurfaceTransfer(
      strokeCtx,
      layerCtx,
      bounds,
      s.brushType,
      s.color,
      opacity,
      alphaLock,
      s.clipPolygon,
      tx,
      ty,
      sx,
      sy,
    );
  }
  return bounds;
}
