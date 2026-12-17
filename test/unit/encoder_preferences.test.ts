import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLocalWebRtcReceiveCodecs,
  getEncoderPreference,
  normalizeEncoderPreference,
  probeLocalHardwareReceiveCodecs,
  resetHardwareReceiveCodecProbeForTests,
  resolveEffectiveVideoCodec,
  saveEncoderPreference,
} from '../../src/core/media/encoder_preferences.ts';

test('encoder preferences recover after GPU changes and preserve generic selection', () => {
  assert.equal(normalizeEncoderPreference(null, true), 'auto');
  assert.equal(normalizeEncoderPreference('nvenc', true), 'nvenc');
  assert.equal(normalizeEncoderPreference('nvenc', false), 'auto');
  assert.equal(normalizeEncoderPreference('generic', true), 'generic');
  assert.equal(normalizeEncoderPreference('amd', false), 'auto');
  const values = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  try {
    saveEncoderPreference('nvenc');
    assert.equal(getEncoderPreference(), 'nvenc');
    assert.equal(getEncoderPreference(false), 'auto');
    assert.equal(values.get('p2sharer_video_encoder'), 'auto');
    saveEncoderPreference('generic');
    assert.equal(getEncoderPreference(false), 'generic');
    values.set('p2sharer_video_encoder', 'unknown-future-backend');
    assert.equal(getEncoderPreference(true), 'auto');
    assert.equal(values.get('p2sharer_video_encoder'), 'auto');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('an encoder saved under the old "Generic (default)" label returns to Automatic once', () => {
  const values = new Map<string, string>([['p2sharer_video_encoder', 'generic']]);
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    },
  });
  try {
    assert.equal(getEncoderPreference(), 'auto');
    assert.equal(values.get('p2sharer_video_encoder'), 'auto');
    saveEncoderPreference('generic');
    assert.equal(getEncoderPreference(), 'generic');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('hardware receive codec probe excludes software-only AV1 and resolves room common codec', async () => {
  const prevReceiver = Object.getOwnPropertyDescriptor(globalThis, 'RTCRtpReceiver');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  resetHardwareReceiveCodecProbeForTests();
  try {
    // Before probing, only H.264 is advertised.
    assert.deepEqual(detectLocalWebRtcReceiveCodecs(), ['h264']);

    Object.defineProperty(globalThis, 'RTCRtpReceiver', {
      configurable: true,
      value: {
        getCapabilities: () => ({
          codecs: [{ mimeType: 'video/H264' }, { mimeType: 'video/H265' }, { mimeType: 'video/AV1' }],
        }),
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaCapabilities: {
          decodingInfo: async (cfg: { video: { contentType: string } }) => ({
            supported: true,
            smooth: true,
            // Simulate hardware HEVC (e.g. Ryzen 5 5600G) + software-only AV1 (dav1d)
            powerEfficient: cfg.video.contentType === 'video/H265',
          }),
        },
      },
    });

    const probed = await probeLocalHardwareReceiveCodecs();
    assert.deepEqual(probed, ['h264', 'hevc']);
    assert.deepEqual(detectLocalWebRtcReceiveCodecs(), ['h264', 'hevc']);

    // Auto codec resolution across room combinations:
    assert.equal(resolveEffectiveVideoCodec('auto', ['h264', 'hevc', 'av1'], [['h264', 'hevc', 'av1']]), 'av1');
    assert.equal(resolveEffectiveVideoCodec('auto', ['h264', 'hevc', 'av1'], [['h264', 'hevc']]), 'hevc');
    assert.equal(
      resolveEffectiveVideoCodec('auto', ['h264', 'hevc', 'av1'], [['h264', 'hevc', 'av1'], ['h264']]),
      'h264',
    );
  } finally {
    resetHardwareReceiveCodecProbeForTests();
    if (prevReceiver) Object.defineProperty(globalThis, 'RTCRtpReceiver', prevReceiver);
    else Reflect.deleteProperty(globalThis, 'RTCRtpReceiver');
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});
