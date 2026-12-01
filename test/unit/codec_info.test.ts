import assert from 'node:assert/strict';
import test from 'node:test';
import {
  codecFromNativeEncoder,
  codecFromRtpStats,
  codecName,
  completeHiddenDecoder,
  describeImplementation,
  validCodecInfo,
} from '../../src/core/media/codec_info.ts';

const report = (entries: Array<Record<string, unknown>>) =>
  new Map(entries.map((entry) => [entry.id as string, entry])) as unknown as RTCStatsReport;

test('implementation strings become readable names with a hardware hint', () => {
  assert.deepEqual(describeImplementation('ExternalDecoder (D3D11VideoDecoder)'), {
    name: 'Direct3D 11',
    hardware: true,
  });
  assert.deepEqual(describeImplementation('MediaFoundationVideoEncodeAccelerator'), {
    name: 'Media Foundation',
    hardware: true,
  });
  assert.deepEqual(describeImplementation('libvpx'), { name: 'libvpx', hardware: false });
  assert.deepEqual(
    describeImplementation('OpenH264', true),
    { name: 'OpenH264', hardware: true },
    'power efficiency wins',
  );
  assert.deepEqual(describeImplementation('ExternalEncoder'), { name: 'WebView2', hardware: true });
  assert.deepEqual(describeImplementation(undefined, false), { name: null, hardware: false });
  assert.deepEqual(describeImplementation('SomethingNew (VendorCodec, other)'), {
    name: 'VendorCodec',
    hardware: null,
  });
});

test('the active encoder and decoder are read from RTP statistics', () => {
  const stats = report([
    { id: 'c1', type: 'codec', mimeType: 'video/H264' },
    { id: 'c2', type: 'codec', mimeType: 'video/AV1' },
    {
      id: 'o1',
      type: 'outbound-rtp',
      kind: 'video',
      codecId: 'c1',
      framesEncoded: 30,
      encoderImplementation: 'ExternalEncoder (MediaFoundationVideoEncodeAccelerator)',
      powerEfficientEncoder: true,
    },
    { id: 'i0', type: 'inbound-rtp', kind: 'audio', codecId: 'c1', framesDecoded: 5 },
    { id: 'i1', type: 'inbound-rtp', kind: 'video', codecId: 'c2', framesDecoded: 12, decoderImplementation: 'dav1d' },
  ]);
  assert.deepEqual(codecFromRtpStats(stats, 'encoder'), {
    codec: 'H.264',
    implementation: 'Media Foundation',
    hardware: true,
  });
  assert.deepEqual(codecFromRtpStats(stats, 'decoder'), { codec: 'AV1', implementation: 'dav1d', hardware: false });
  const idle = report([{ id: 'o1', type: 'outbound-rtp', kind: 'video', codecId: 'c1', framesEncoded: 0 }]);
  assert.equal(codecFromRtpStats(idle, 'encoder'), null, 'a sender that encoded nothing has no active encoder');
});

test('native capture encoders and peer payloads are validated', () => {
  assert.deepEqual(codecFromNativeEncoder({ kind: 'nvenc', codec: 'hevc' }), {
    codec: 'HEVC',
    implementation: 'NVIDIA NVENC',
    hardware: true,
  });
  assert.equal(codecFromNativeEncoder({ kind: 'jpeg', codec: 'h264' }), null);
  assert.equal(codecName('video/VP9'), 'VP9');
  assert.equal(validCodecInfo({ codec: 'H.264', implementation: 'NVIDIA NVENC', hardware: true }), true);
  assert.equal(validCodecInfo({ codec: 'H.264', implementation: null, hardware: null }), true);
  assert.equal(validCodecInfo({ codec: 'MJPEG', implementation: null, hardware: null }), false);
  assert.equal(validCodecInfo({ codec: 'H.264', implementation: '<img src=x>', hardware: true }), false);
  assert.equal(validCodecInfo({ codec: 'H.264', implementation: 'x'.repeat(49), hardware: true }), false);
});

test('a decoder name withheld by Chromium falls back to the MediaCapabilities hint', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const probes: string[] = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaCapabilities: {
        decodingInfo: async (config: { video: { contentType: string } }) => {
          probes.push(config.video.contentType);
          return { supported: true, powerEfficient: config.video.contentType === 'video/H264' };
        },
      },
    },
  });
  try {
    assert.deepEqual(await completeHiddenDecoder({ codec: 'H.264', implementation: null, hardware: null }), {
      codec: 'H.264',
      implementation: 'WebView2',
      hardware: true,
    });
    assert.deepEqual(await completeHiddenDecoder({ codec: 'VP9', implementation: null, hardware: null }), {
      codec: 'VP9',
      implementation: 'WebView2',
      hardware: false,
    });
    await completeHiddenDecoder({ codec: 'H.264', implementation: null, hardware: null });
    assert.deepEqual(probes, ['video/H264', 'video/VP9'], 'each codec is probed once');
    const reported = { codec: 'AV1', implementation: 'dav1d', hardware: false };
    assert.equal(await completeHiddenDecoder(reported), reported, 'a reported decoder is kept');
    assert.equal(await completeHiddenDecoder(null), null);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});
