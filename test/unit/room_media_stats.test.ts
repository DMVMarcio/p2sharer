import assert from 'node:assert/strict';
import { test } from 'node:test';
import { streamSlotKey } from '../../src/core/media/media_streams.ts';
import type { RoomSlotInfo } from '../../src/core/types.ts';
import { RoomMediaStatsController, type RoomMediaStatsHost } from '../../src/p2p/room_media_stats.ts';

const reports = (entries: Array<Record<string, unknown>>) =>
  new Map(entries.map((entry) => [entry.id as string, entry])) as unknown as RTCStatsReport;

const track = { getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }) } as unknown as MediaStreamTrack;
const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;

function fakeHost(overrides: Partial<RoomMediaStatsHost> & { slots: RoomSlotInfo[] }) {
  const sent: Array<{ payload: unknown; target?: string }> = [];
  const host: RoomMediaStatsHost = {
    getPeers: () => ({}),
    getRoomSlots: () => overrides.slots,
    getLocalStream: () => null,
    getTargetFps: () => 60,
    isLocalMedia: () => true,
    hasLocalViewers: () => true,
    getNativeReceiver: () => undefined,
    getNativeSenderStats: async () => undefined,
    getTrackedPing: () => null,
    setTrackedPing: () => {},
    sendEncoder: (payload, target) => sent.push({ payload, target }),
    ...overrides,
  };
  return { host, sent };
}

test('a local stream shares its native encoder with viewers once per change', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const slot = { peerId: 'local/screen', mediaId: 'screen', isLocal: true, isStreaming: true, stream } as RoomSlotInfo;
  let native = { kind: 'nvenc', codec: 'h264' };
  let local = true;
  const { host, sent } = fakeHost({
    slots: [slot],
    isLocalMedia: () => local,
    getNativeSenderStats: async () => [{ bytes: 1000, frames: 60, encoder: native }] as never,
  });
  const stats = new RoomMediaStatsController(host);

  const first = await stats.peerStats(slot.peerId);
  assert.deepEqual(first?.encoder, { codec: 'H.264', implementation: 'NVIDIA NVENC', hardware: true });
  assert.deepEqual(sent, [{ payload: { mediaId: 'screen', encoder: first?.encoder }, target: undefined }]);

  context.mock.timers.tick(1000);
  await stats.peerStats(slot.peerId);
  assert.equal(sent.length, 1, 'an unchanged encoder is not announced again');

  native = { kind: 'nvenc', codec: 'hevc' };
  context.mock.timers.tick(1000);
  await stats.peerStats(slot.peerId);
  assert.equal((sent[1]?.payload as { encoder: { codec: string } }).encoder.codec, 'HEVC');

  stats.replayEncoders('late-viewer');
  assert.deepEqual(sent.at(-1), {
    payload: { mediaId: 'screen', encoder: sent[1].payload.encoder },
    target: 'late-viewer',
  });

  local = false;
  context.mock.timers.tick(10_000);
  stats.sampleLocalEncoders(Date.now());
  const before = sent.length;
  stats.replayEncoders('another-viewer');
  assert.equal(sent.length, before, 'encoders of stopped media are forgotten');
});

test("a viewer sees the streamer's announced encoder and its own decoder", async () => {
  const mediaId = 'cam';
  const slot = {
    peerId: streamSlotKey('streamer', mediaId),
    ownerPeerId: 'streamer',
    mediaId,
    isLocal: false,
    isStreaming: true,
    stream,
  } as RoomSlotInfo;
  const receiverStats = reports([
    { id: 'c', type: 'codec', mimeType: 'video/H264' },
    {
      id: 'in',
      type: 'inbound-rtp',
      kind: 'video',
      codecId: 'c',
      framesDecoded: 10,
      bytesReceived: 5000,
      timestamp: 1,
      decoderImplementation: 'ExternalDecoder (D3D11VideoDecoder)',
    },
  ]);
  const pc = {
    getReceivers: () => [{ track, getStats: async () => receiverStats }],
    getStats: async () => reports([]),
  };
  const { host } = fakeHost({ slots: [slot], getPeers: () => ({ streamer: pc }) });
  const stats = new RoomMediaStatsController(host);

  stats.receiveEncoder('streamer', {
    mediaId: 'bad id!',
    encoder: { codec: 'H.264', implementation: null, hardware: null },
  });
  stats.receiveEncoder('streamer', { mediaId, encoder: { codec: 'MJPEG', implementation: null, hardware: null } });
  stats.receiveEncoder('streamer', {
    mediaId,
    encoder: { codec: 'AV1', implementation: 'NVIDIA NVENC', hardware: true },
  });

  const result = await stats.peerStats(slot.peerId);
  assert.deepEqual(result?.encoder, { codec: 'AV1', implementation: 'NVIDIA NVENC', hardware: true });
  assert.deepEqual(result?.decoder, { codec: 'H.264', implementation: 'Direct3D 11', hardware: true });

  const inbound = receiverStats.get('in') as Record<string, number>;
  Object.assign(inbound, { framesDecoded: 70, totalProcessingDelay: 1.2, bytesReceived: 90_000, timestamp: 1001 });
  stats['peerStatsCache'].clear();
  assert.equal((await stats.peerStats(slot.peerId))?.videoDelayMs, 20, '1.2 s spread over 60 new frames');

  stats.removePeer('streamer');
  const afterLeave = await stats.peerStats(slot.peerId);
  assert.equal(afterLeave?.encoder, null, 'a departed streamer leaves no encoder behind');
});
