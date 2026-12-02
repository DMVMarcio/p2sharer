import type { StreamPointerShape } from '../../components/room/stream/StreamPointerGlyph';
import type { BoardPoint } from './whiteboard_scene';

/** Pointer cursor style for the active tool. */
export function toolToBrushStyle(tool: string, brushType?: string): 'round' | 'pixel' | 'blend' {
  if (tool === 'brush') {
    if (brushType === 'pixel') return 'pixel';
    if (brushType === 'smudge' || brushType === 'blur') return 'blend';
  }
  return 'round';
}

export function toolToCursorShape(tool: string): StreamPointerShape {
  if (tool === 'hand') return 'hand';
  if (tool === 'move') return 'move';
  if (tool === 'eyedropper') return 'eyedropper';
  if (tool === 'bucket') return 'bucket';
  if (tool === 'text') return 'text';
  if (tool === 'selectRect') return 'selectRect';
  if (tool === 'selectEllipse') return 'selectEllipse';
  if (tool === 'lasso') return 'lasso';
  if (tool === 'wand') return 'wand';
  if (tool === 'pointer') return 'pointer';
  return 'brush';
}

export function constrainShapeEndpoints(
  start: BoardPoint,
  current: BoardPoint,
  shiftKey: boolean,
  altKey: boolean,
  mode: 'rect' | 'line',
): [BoardPoint, BoardPoint] {
  let dx = current.x - start.x;
  let dy = current.y - start.y;
  if (mode === 'line') {
    if (shiftKey && (dx !== 0 || dy !== 0)) {
      const len = Math.hypot(dx, dy);
      const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      dx = Math.round(Math.cos(snappedAngle) * len * 100) / 100;
      dy = Math.round(Math.sin(snappedAngle) * len * 100) / 100;
    }
    const end: BoardPoint = { x: Math.round((start.x + dx) * 100) / 100, y: Math.round((start.y + dy) * 100) / 100 };
    const begin: BoardPoint = altKey
      ? { x: Math.round((start.x - dx) * 100) / 100, y: Math.round((start.y - dy) * 100) / 100 }
      : start;
    return [begin, end];
  }
  if (shiftKey) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * side;
    dy = (dy < 0 ? -1 : 1) * side;
  }
  const end: BoardPoint = { x: Math.round((start.x + dx) * 100) / 100, y: Math.round((start.y + dy) * 100) / 100 };
  const begin: BoardPoint = altKey
    ? { x: Math.round((start.x - dx) * 100) / 100, y: Math.round((start.y - dy) * 100) / 100 }
    : start;
  return [begin, end];
}

export function pointerPressure(event: { pointerType?: string; pressure?: number }, final = false): number | undefined {
  if (event.pointerType === 'pen') {
    if (final && (!event.pressure || event.pressure <= 0)) return 0.02;
    if (typeof event.pressure === 'number' && event.pressure > 0) {
      return Math.round(Math.max(0.02, Math.min(1, event.pressure)) * 1000) / 1000;
    }
    return final ? 0.02 : 0.15;
  }
  if (typeof event.pressure === 'number' && event.pressure > 0 && event.pressure !== 0.5) {
    return Math.round(Math.max(0.02, Math.min(1, event.pressure)) * 1000) / 1000;
  }
  return undefined;
}

export function buildEllipsePolygon(a: BoardPoint, b: BoardPoint, segments = 36): BoardPoint[] {
  const cx = (a.x + b.x) / 2,
    cy = (a.y + b.y) / 2;
  const rx = Math.abs(b.x - a.x) / 2,
    ry = Math.abs(b.y - a.y) / 2;
  if (rx < 1 || ry < 1) return [];
  const pts: BoardPoint[] = [];
  for (let i = 0; i < segments; i++) {
    const theta = (i / segments) * Math.PI * 2;
    pts.push({
      x: Math.round((cx + Math.cos(theta) * rx) * 100) / 100,
      y: Math.round((cy + Math.sin(theta) * ry) * 100) / 100,
    });
  }
  return pts;
}

export function buildRectPolygon(a: BoardPoint, b: BoardPoint): BoardPoint[] {
  const x0 = Math.min(a.x, b.x),
    x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y),
    y1 = Math.max(a.y, b.y);
  if (x1 - x0 < 1 || y1 - y0 < 1) return [];
  return [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ];
}
