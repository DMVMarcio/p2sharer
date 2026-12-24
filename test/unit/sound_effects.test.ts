import assert from 'node:assert/strict';
import { test } from 'node:test';

test('simultaneous identical cues play once while different or later cues still play', async (context) => {
  let now = 1000;
  let started = 0;
  context.mock.method(performance, 'now', () => now);
  const node = () => ({ gain: { setValueAtTime() {} }, connect() {}, disconnect() {}, start: () => started++ });
  class FakeAudioContext {
    sampleRate = 48000;
    currentTime = 0;
    state = 'running';
    destination = {};
    createGain = node;
    createBufferSource = node;
    createBuffer = () => ({ copyToChannel() {} });
  }
  const previous = globalThis.window;
  (globalThis as any).window = { AudioContext: FakeAudioContext };
  try {
    const { SoundEffectsManager } = await import('../../src/ui/sound_effects.ts');
    const sounds = new SoundEffectsManager();
    for (let index = 0; index < 5; index++) sounds.playWatchStreamStop();
    assert.equal(started, 1);
    sounds.playScreenShareStop();
    assert.equal(started, 2);
    now += 400;
    sounds.playWatchStreamStop();
    assert.equal(started, 3);
    sounds.preview('message', 0.5);
    sounds.preview('message', 0.5);
    assert.equal(started, 5, 'settings previews always play');
  } finally {
    (globalThis as any).window = previous;
  }
});
