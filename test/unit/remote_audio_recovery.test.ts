import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomRemoteMedia, type RoomRemoteMediaHost } from '../../src/p2p/room_remote_media.ts';
import type { StreamDescriptor } from '../../src/core/media/media_streams.ts';

const screen: StreamDescriptor = {
  id: 'screen-1',
  kind: 'screen',
  label: 'Screen',
  videoTrackId: 'video-1',
  fps: 60,
  bitrate: 8000,
  hasAudio: true,
};

function viewer(audioMuted: boolean) {
  const host = { isPreviewOnly: () => false } as unknown as RoomRemoteMediaHost;
  const incoming = new RoomRemoteMedia(host);
  const audio = { id: 'audio-1', kind: 'audio', readyState: 'live', muted: audioMuted };
  const video = { id: 'video-1', kind: 'video', readyState: 'live', muted: false };
  const stream = { getAudioTracks: () => [audio], getVideoTracks: () => [video] } as unknown as MediaStream;
  incoming.media.set('host', new Map([[screen.id, stream]]));
  return { incoming, audio };
}

test('screen audio that never delivers a packet is recovered a bounded number of times', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { incoming } = viewer(true);
  const requests: number[] = [];
  for (let second = 0; second <= 120; second += 2) {
    const change = incoming.acceptManifest('host', [screen], 1);
    assert.equal(change?.missingVideo, false, 'working video is never restarted');
    if (change?.missingAudio) requests.push(second);
    context.mock.timers.tick(2000);
  }
  assert.equal(requests.length, 3);
  assert.ok(requests[0]! >= 6, 'a normal startup is left alone');
  assert.ok(requests[1]! - requests[0]! > 8, 'attempts outlast the request cooldown');
});

test('playing audio and audio that starts late never request recovery', (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { incoming, audio } = viewer(true);
  for (let second = 0; second <= 60; second += 2) {
    if (second === 6) audio.muted = false;
    assert.equal(incoming.acceptManifest('host', [screen], 1)?.missingAudio, false);
    context.mock.timers.tick(2000);
  }
});
