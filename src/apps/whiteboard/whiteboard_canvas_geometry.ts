import type { BoardPoint } from './whiteboard_scene';

/** A pixel rectangle that changed on a layer or buffer. */
export interface DirtyRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function unionRects(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w);
  const y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function clampRect(r: DirtyRect | null, width: number, height: number): DirtyRect | null {
  if (!r) return null;
  const x0 = Math.max(0, Math.floor(r.x));
  const y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(width, Math.ceil(r.x + r.w));
  const y1 = Math.min(height, Math.ceil(r.y + r.h));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function copyPatchClamped(
  srcCanvas: HTMLCanvasElement,
  centerX: number,
  centerY: number,
  size: number,
  dstCtx: CanvasRenderingContext2D,
): void {
  dstCtx.clearRect(0, 0, size, size);
  const sx0 = centerX - size / 2;
  const sy0 = centerY - size / 2;
  const cx0 = Math.max(0, sx0);
  const cy0 = Math.max(0, sy0);
  const cx1 = Math.min(srcCanvas.width, sx0 + size);
  const cy1 = Math.min(srcCanvas.height, sy0 + size);
  const cw = cx1 - cx0;
  const ch = cy1 - cy0;
  if (cw <= 0 || ch <= 0) return;
  dstCtx.drawImage(srcCanvas, cx0, cy0, cw, ch, cx0 - sx0, cy0 - sy0, cw, ch);
}

export function buildFinalizedSegments(
  points: readonly BoardPoint[],
  fromPointIdx: number,
  toPointIdx: number,
  smoothing: boolean,
  hasSubdivide: boolean,
): BoardPoint[] {
  if (toPointIdx <= fromPointIdx || points.length < 2) return [];
  const startIdx = Math.max(0, fromPointIdx);
  const endIdx = Math.min(points.length - 1, toPointIdx);
  if (endIdx <= startIdx) return [];

  if (!hasSubdivide) {
    return points.slice(startIdx, endIdx + 1);
  }

  const steps = smoothing ? 8 : 4;
  const result: BoardPoint[] = [];
  for (let i = startIdx; i < endIdx; i++) {
    const start: BoardPoint =
      i === 0
        ? points[0]
        : {
            x: (points[i - 1].x + points[i].x) / 2,
            y: (points[i - 1].y + points[i].y) / 2,
            ...(points[i - 1].p !== undefined || points[i].p !== undefined
              ? { p: ((points[i - 1].p ?? 0.5) + (points[i].p ?? 0.5)) / 2 }
              : {}),
          };
    const c = points[i];
    const e: BoardPoint = {
      x: (points[i].x + points[i + 1].x) / 2,
      y: (points[i].y + points[i + 1].y) / 2,
      ...(points[i].p !== undefined || points[i + 1].p !== undefined
        ? { p: ((points[i].p ?? 0.5) + (points[i + 1].p ?? 0.5)) / 2 }
        : {}),
    };
    if (result.length === 0) result.push(start);
    const p0 = start.p,
      pc = c.p,
      pe = e.p;
    const hasP = p0 !== undefined || pc !== undefined || pe !== undefined;
    for (let step = 1; step <= steps; step++) {
      const t = step / steps,
        u = 1 - t;
      result.push({
        x: u * u * start.x + 2 * u * t * c.x + t * t * e.x,
        y: u * u * start.y + 2 * u * t * c.y + t * t * e.y,
        ...(hasP ? { p: u * u * (p0 ?? 0.5) + 2 * u * t * (pc ?? 0.5) + t * t * (pe ?? 0.5) } : {}),
      });
    }
  }
  return result;
}

export function buildTailSegment(
  points: readonly BoardPoint[],
  smoothing: boolean,
  hasSubdivide: boolean,
): BoardPoint[] {
  if (points.length === 0) return [];
  if (points.length === 1) return [points[0]];
  const last = points.length - 1;
  if (!hasSubdivide) {
    return [points[last - 1], points[last]];
  }
  const steps = smoothing ? 8 : 4;
  const start: BoardPoint = {
    x: (points[last - 1].x + points[last].x) / 2,
    y: (points[last - 1].y + points[last].y) / 2,
    ...(points[last - 1].p !== undefined || points[last].p !== undefined
      ? { p: ((points[last - 1].p ?? 0.5) + (points[last].p ?? 0.5)) / 2 }
      : {}),
  };
  const c = points[last];
  const e = points[last];
  const result: BoardPoint[] = [start];
  const p0 = start.p,
    pc = c.p,
    pe = e.p;
  const hasP = p0 !== undefined || pc !== undefined || pe !== undefined;
  for (let step = 1; step <= steps; step++) {
    const t = step / steps,
      u = 1 - t;
    result.push({
      x: u * u * start.x + 2 * u * t * c.x + t * t * e.x,
      y: u * u * start.y + 2 * u * t * c.y + t * t * e.y,
      ...(hasP ? { p: u * u * (p0 ?? 0.5) + 2 * u * t * (pc ?? 0.5) + t * t * (pe ?? 0.5) } : {}),
    });
  }
  return result;
}

export function applyClipPolygon(
  ctx: CanvasRenderingContext2D,
  clipPolygon: readonly BoardPoint[] | undefined,
  tx: number,
  ty: number,
  sx: number,
  sy: number,
): void {
  if (!clipPolygon?.length) return;
  ctx.beginPath();
  clipPolygon.forEach((p, idx) => {
    const px = tx + p.x * sx,
      py = ty + p.y * sy;
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.clip('evenodd');
}
