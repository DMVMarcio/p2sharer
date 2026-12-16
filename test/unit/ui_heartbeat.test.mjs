import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const fixture = { tauri: true, label: 'main', beats: [], frames: [], timers: [], now: 0 };
globalThis.heartbeatFixture = fixture;
const bundle = await build({
  entryPoints: ['src/core/ui/ui_heartbeat.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  define: {
    performance: 'heartbeatFixture.clock',
    requestAnimationFrame: 'heartbeatFixture.requestFrame',
    setInterval: 'heartbeatFixture.every',
  },
  plugins: [
    {
      name: 'fixture',
      setup(builder) {
        builder.onResolve({ filter: /^@tauri-apps|i18n\/index/ }, (args) => ({
          path: args.path,
          namespace: 'fixture',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, (args) => ({
          contents: args.path.endsWith('core')
            ? 'const f = globalThis.heartbeatFixture; export const isTauri = () => f.tauri; export const invoke = async (command, payload) => { f.beats.push({ command, ...payload }); };'
            : args.path.endsWith('window')
              ? 'export const getCurrentWindow = () => ({ label: globalThis.heartbeatFixture.label });'
              : "export const getLanguage = () => 'pt-BR';",
        }));
      },
    },
  ],
});
fixture.clock = { now: () => fixture.now };
fixture.requestFrame = (callback) => fixture.frames.push(callback);
fixture.every = (callback) => fixture.timers.push(callback);
const { startUiHeartbeat } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('only the main desktop window reports to the watchdog', () => {
  fixture.label = 'pip-1';
  startUiHeartbeat();
  fixture.label = 'main';
  fixture.tauri = false;
  startUiHeartbeat();
  fixture.tauri = true;
  assert.equal(fixture.beats.length + fixture.timers.length, 0);
});

test('beats say when the page stopped drawing and when it draws again', () => {
  startUiHeartbeat();
  assert.deepEqual(fixture.beats[0], { command: 'ui_heartbeat', rendering: true, language: 'pt-BR' });
  const second = () => {
    fixture.now += 1000;
    fixture.timers[0]();
    return fixture.beats.at(-1).rendering;
  };
  assert.deepEqual([second(), second(), second()], [true, true, false]);
  assert.equal(fixture.frames.length, 1, 'missing frames must not pile up');
  fixture.frames.shift()();
  assert.equal(second(), true);
});
