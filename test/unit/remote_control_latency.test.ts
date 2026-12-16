import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InputEchoMeter } from '../../src/core/stream/remote_control_latency.ts';

test('a move is timed until the host cursor reaches the same point', () => {
  const meter = new InputEchoMeter();
  for (let i = 0; i < 20; i++) {
    meter.sent(i / 20, 0.5, i * 10);
    // The host rounds to whole pixels.
    meter.echoed(i / 20 + 0.0003, 0.5, i * 10 + 40);
  }
  assert.deepEqual(meter.take(), { samples: 20, medianMs: 40, p95Ms: 40 });
  assert.equal(meter.take(), null, 'each reading covers only new samples');
});

test('skipped moves, a resting cursor and the host moving the mouse add no samples', () => {
  const meter = new InputEchoMeter();
  meter.sent(0.1, 0.1, 0);
  meter.sent(0.2, 0.2, 5);
  meter.sent(0.3, 0.3, 10);
  meter.echoed(0.3, 0.3, 50);
  meter.echoed(0.3, 0.3, 60);
  meter.echoed(0.1, 0.1, 70);
  meter.echoed(0.8, 0.8, 80);
  assert.deepEqual(meter.take(), { samples: 1, medianMs: 40, p95Ms: 40 });
});

test('a move that was never answered expires', () => {
  const meter = new InputEchoMeter();
  meter.sent(0.4, 0.4, 0);
  meter.echoed(0.4, 0.4, 10_000);
  assert.equal(meter.take(), null);
});
