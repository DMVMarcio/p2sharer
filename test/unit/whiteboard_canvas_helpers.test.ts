import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEllipsePolygon,
  buildRectPolygon,
  constrainShapeEndpoints,
  pointerPressure,
  toolToBrushStyle,
  toolToCursorShape,
} from '../../src/apps/whiteboard/whiteboard_canvas_input.ts';
import {
  buildFinalizedSegments,
  buildTailSegment,
  clampRect,
  unionRects,
} from '../../src/apps/whiteboard/whiteboard_canvas_geometry.ts';

test('shape endpoints snap lines to 45 degrees, square rectangles and grow from the center with Alt', () => {
  const start = { x: 100, y: 100 };
  const [lineStart, lineEnd] = constrainShapeEndpoints(start, { x: 200, y: 190 }, true, false, 'line');
  assert.deepEqual(lineStart, start);
  assert.ok(Math.abs(lineEnd.x - 100 - (lineEnd.y - 100)) < 0.02, 'a shifted line snaps to the diagonal');

  const [rectStart, rectEnd] = constrainShapeEndpoints(start, { x: 160, y: 120 }, true, false, 'rect');
  assert.deepEqual(rectStart, start);
  assert.deepEqual(rectEnd, { x: 160, y: 160 });

  const [centerStart, centerEnd] = constrainShapeEndpoints(start, { x: 130, y: 80 }, false, true, 'rect');
  assert.deepEqual(centerStart, { x: 70, y: 120 });
  assert.deepEqual(centerEnd, { x: 130, y: 80 });
});

test('pen pressure is clamped and ends lightly while mouse input reports no pressure', () => {
  assert.equal(pointerPressure({ pointerType: 'pen', pressure: 0.6 }), 0.6);
  assert.equal(pointerPressure({ pointerType: 'pen', pressure: 0 }), 0.15);
  assert.equal(pointerPressure({ pointerType: 'pen', pressure: 0 }, true), 0.02);
  assert.equal(pointerPressure({ pointerType: 'mouse', pressure: 0.5 }), undefined);
  assert.equal(pointerPressure({ pointerType: 'touch', pressure: 0.8 }), 0.8);
});

test('selection polygons ignore degenerate drags', () => {
  assert.deepEqual(buildRectPolygon({ x: 10, y: 10 }, { x: 10.5, y: 40 }), []);
  assert.deepEqual(buildRectPolygon({ x: 30, y: 40 }, { x: 10, y: 10 }), [
    { x: 10, y: 10 },
    { x: 30, y: 10 },
    { x: 30, y: 40 },
    { x: 10, y: 40 },
  ]);
  assert.deepEqual(buildEllipsePolygon({ x: 0, y: 0 }, { x: 1, y: 40 }), []);
  const ellipse = buildEllipsePolygon({ x: 0, y: 0 }, { x: 40, y: 20 }, 4);
  assert.deepEqual(ellipse, [
    { x: 40, y: 10 },
    { x: 20, y: 20 },
    { x: 0, y: 10 },
    { x: 20, y: 0 },
  ]);
});

test('tools map to their cursor and brush styles', () => {
  assert.equal(toolToCursorShape('lasso'), 'lasso');
  assert.equal(toolToCursorShape('gradient'), 'brush');
  assert.equal(toolToBrushStyle('brush', 'pixel'), 'pixel');
  assert.equal(toolToBrushStyle('brush', 'smudge'), 'blend');
  assert.equal(toolToBrushStyle('eraser'), 'round');
});

test('dirty rectangles union and clamp to the canvas', () => {
  assert.equal(unionRects(null, null), null);
  assert.deepEqual(unionRects({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 20, w: 10, h: 5 }), {
    x: 0,
    y: 0,
    w: 15,
    h: 25,
  });
  assert.deepEqual(clampRect({ x: -4.5, y: 2.2, w: 20, h: 200 }, 10, 100), { x: 0, y: 2, w: 10, h: 98 });
  assert.equal(clampRect({ x: 20, y: 0, w: 5, h: 5 }, 10, 10), null);
});

test('live stroke segments subdivide only finished curve spans and keep pressure', () => {
  const points = [
    { x: 0, y: 0, p: 0.2 },
    { x: 10, y: 0, p: 0.4 },
    { x: 20, y: 10, p: 0.6 },
  ];
  assert.deepEqual(buildFinalizedSegments(points, 0, 2, false, false), points);
  const curved = buildFinalizedSegments(points, 0, 1, false, true);
  assert.equal(curved.length, 5, 'start plus four quadratic steps');
  assert.deepEqual(curved[0], points[0]);
  const end = curved.at(-1)!;
  assert.deepEqual([end.x, end.y], [5, 0], 'the first span ends at the midpoint toward the next point');
  assert.ok(Math.abs((end.p ?? 0) - 0.3) < 1e-9, 'pressure is interpolated');
  const tail = buildTailSegment(points, true, true);
  assert.equal(tail.length, 9, 'start plus eight smoothed steps');
  assert.deepEqual(tail.at(-1), points[2]);
});
