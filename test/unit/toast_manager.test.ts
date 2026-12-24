import test from 'node:test';
import assert from 'node:assert/strict';
import { ToastManager, type ToastItem } from '../../src/core/ui/toast_manager.ts';

test('toast lifetime pauses, resumes with the remaining time, and stays independent of other notifications', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const manager = new ToastManager();
  let items: ToastItem[] = [];
  const unsubscribe = manager.subscribe((value) => {
    items = value;
  });
  manager.show('Saved', 1000, 'success');
  const id = items[0].id;
  assert.equal(items[0].type, 'success');
  context.mock.timers.tick(400);
  manager.pause(id);
  manager.pause(id);
  manager.show('Failed', 200, 'error');
  context.mock.timers.tick(5000);
  assert.deepEqual(
    items.map((item) => item.id),
    [id],
  );
  assert.equal(items[0].paused, true);
  manager.resume(id);
  manager.resume(id);
  context.mock.timers.tick(599);
  assert.equal(items.length, 1);
  context.mock.timers.tick(1);
  assert.equal(items.length, 0);
  manager.show('Removed', 100);
  manager.pause(items[0].id);
  manager.remove(items[0].id);
  manager.resume(id);
  context.mock.timers.tick(1000);
  assert.equal(items.length, 0);
  unsubscribe();
});

test('toasts wait for the minimized window to return and then get their full time', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const manager = new ToastManager();
  let items: ToastItem[] = [];
  manager.subscribe((value) => {
    items = value;
  });
  manager.show('Before', 1000);
  context.mock.timers.tick(900);
  manager.setHeld(true);
  manager.show('While minimized', 1000, 'info', { dedupeKey: 'group' });
  const [before, during] = items;
  context.mock.timers.tick(600_000);
  manager.resume(during.id);
  manager.show('Updated', 1000, 'info', { dedupeKey: 'group' });
  context.mock.timers.tick(600_000);
  assert.deepEqual(
    items.map((item) => [item.id, item.message, item.paused]),
    [
      [before.id, 'Before', true],
      [during.id, 'Updated', true],
    ],
  );
  const cycle = items[1].cycle;
  manager.setHeld(false);
  assert.ok(items[1].cycle > cycle, 'the progress bar restarts with the countdown');
  context.mock.timers.tick(999);
  assert.equal(items.length, 2);
  assert.equal(manager.has('group'), true);
  context.mock.timers.tick(1);
  assert.equal(items.length, 0);
  assert.equal(manager.has('group'), false);
});

test('a long absence keeps only the latest toasts', () => {
  const manager = new ToastManager();
  let items: ToastItem[] = [];
  manager.subscribe((value) => {
    items = value;
  });
  manager.setHeld(true);
  for (let index = 0; index < 20; index++) manager.show(`Notice ${index}`, 1000);
  assert.ok(items.length < 10);
  assert.equal(items.at(-1)?.message, 'Notice 19');
});
