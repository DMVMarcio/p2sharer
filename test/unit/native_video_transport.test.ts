import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validNativeSignal, NativeVideoTransport } from '../../src/p2p/native_video_transport.ts';
import { registerNativeSenderSource, nativeSenderSource } from '../../src/video/native_sender_source.ts';

test('native signaling bounds SDP/candidates and ties offer to advertised media identity', () => {
  const offer = {
    id: 'route',
    mediaId: 'screen',
    kind: 'offer',
    sdp: 'v=0',
    descriptor: { id: 'screen', kind: 'screen', label: 'Screen', videoTrackId: 'track', fps: 60, bitrate: 15000 },
  };
  assert.equal(validNativeSignal(offer), true);
  assert.equal(validNativeSignal({ ...offer, mediaId: 'other' }), false);
  assert.equal(validNativeSignal({ ...offer, sdp: 'a'.repeat(128 * 1024 + 1) }), false);
  assert.equal(
    validNativeSignal({ id: 'route', mediaId: 'screen', kind: 'ice', candidate: { candidate: 'a'.repeat(4097) } }),
    false,
  );
  assert.equal(validNativeSignal({ id: '../route', mediaId: 'screen', kind: 'stop' }), false);
  assert.equal(
    validNativeSignal({ id: 'route', mediaId: 'screen', kind: 'reject', reason: 'connection_failed' }),
    true,
  );
  assert.equal(validNativeSignal({ id: 'route', mediaId: 'screen', kind: 'reject', reason: 'x'.repeat(101) }), false);
});
test('native source registration is track-specific and ended tracks cannot authorize a sender', () => {
  const track = { id: 'track', readyState: 'live' } as MediaStreamTrack;
  const other = { id: 'track', readyState: 'live' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'generation' });
  assert.equal(nativeSenderSource(track)?.sessionId, 'capture');
  assert.equal(nativeSenderSource(other), undefined);
  Object.assign(track, { readyState: 'ended' });
  assert.equal(nativeSenderSource(track), undefined);
});
test('generic tracks retain normal publication without native commands or timers', () => {
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => assert.fail(),
    permitted: () => true,
    receive: () => assert.fail(),
    fallback: () => assert.fail(),
  });
  const stream = { getVideoTracks: () => [{ readyState: 'live' }] } as unknown as MediaStream;
  assert.equal(
    native.dispatch('peer', stream, {
      id: 'camera',
      kind: 'camera',
      label: 'Camera',
      videoTrackId: 'track',
      fps: 30,
      bitrate: 5000,
    }),
    false,
  );
  native.close();
});
test('stopping a local source never closes a remote source with the same media ID', () => {
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
  });
  const internal = native as any;
  let closedRemote = 0;
  internal.outgoing.set('peer/screen', {
    id: 'local-route',
    peer: 'peer',
    descriptor: { id: 'screen' },
    source: { feedbackToken: 'local-token' },
    offered: false,
    timer: setTimeout(() => {}, 1000),
  });
  internal.incoming.set('peer/screen', {
    id: 'remote-route',
    peer: 'peer',
    descriptor: { id: 'screen' },
    pc: { close: () => closedRemote++ },
    timer: setInterval(() => {}, 1000),
  });
  native.stop('screen');
  assert.equal(internal.outgoing.size, 0);
  assert.equal(internal.incoming.size, 1);
  assert.equal(closedRemote, 0);
  native.stop('screen', 'peer');
  assert.equal(internal.incoming.size, 0);
  assert.equal(closedRemote, 1);
  native.close();
});

test('failed native sender route blocks redispatch until explicitly cleared, even across stops', () => {
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
  });
  const internal = native as any;
  const track = { id: 'track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const descriptor = {
    id: 'screen',
    kind: 'screen' as const,
    label: 'Screen',
    videoTrackId: 'track',
    fps: 60,
    bitrate: 15000,
  };
  const route = {
    id: 'route',
    peer: 'peer',
    descriptor,
    source: { sessionId: 'capture', feedbackToken: 'token' },
    offered: false,
    timer: setTimeout(() => {}, 1000),
  };
  internal.outgoing.set('peer/screen', route);
  internal.fail(route);
  assert.equal(native.isBlocked('peer', 'screen'), true);
  assert.equal(native.dispatch('peer', stream, descriptor), false);

  native.stop('screen', 'peer');
  assert.equal(native.isBlocked('peer', 'screen'), true, 'Stopping a route must not wipe the failure block');
  assert.equal(native.dispatch('peer', stream, descriptor), false);

  native.clearBlocked('screen', 'peer');
  assert.equal(native.isBlocked('peer', 'screen'), false);
  native.close();
});

function receiverFixture(context: any) {
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  const messages: any[] = [];
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: (_peer, signal) => messages.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
  });
  const pc = {
    connectionState: 'connecting',
    iceConnectionState: 'connected',
    getStats: async () => new Map(),
    close() {
      this.connectionState = 'closed';
    },
  };
  const route = {
    id: 'remote-route',
    peer: 'peer',
    descriptor: { id: 'screen' },
    pc,
    started: 0,
    timer: setInterval(() => {}, 60_000),
  };
  const internal = native as any;
  internal.incoming.set('peer/screen', route);
  context.after(() => native.close());
  return {
    native,
    pc,
    route,
    messages,
    internal,
    at: (time: number) => {
      now = time;
    },
  };
}

test('native receiver gives negotiation its own deadline and checks first video after connection', async (context) => {
  const f = receiverFixture(context);
  f.at(4000);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages.length, 0, 'ICE connected does not mean DTLS and media are ready');
  f.at(9000);
  f.pc.connectionState = 'connected';
  await f.internal.checkReceiver(f.route);
  f.at(14500);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages.length, 0, 'First-video grace starts at the completed connection');
  f.at(15000);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages[0]?.kind, 'reject');
  assert.equal(f.pc.connectionState, 'closed');
});

test('native receiver still falls back when setup never completes', async (context) => {
  const f = receiverFixture(context);
  f.at(10000);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages[0]?.kind, 'reject');
  assert.equal(f.pc.connectionState, 'closed');
});

test('native receiver falls back for received but undecodable packets', async (context) => {
  const f = receiverFixture(context);
  f.pc.connectionState = 'connected';
  f.pc.getStats = async () =>
    new Map([['video', { type: 'inbound-rtp', kind: 'video', framesReceived: 5, framesDecoded: 0 }]]);
  await f.internal.checkReceiver(f.route);
  f.at(6000);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages[0]?.reason, 'no_video_before_receiver_deadline');
  assert.equal(f.pc.connectionState, 'closed');
});

test('native receiver stops startup checks once frames decode', async (context) => {
  const f = receiverFixture(context);
  let samples = 0;
  f.pc.getStats = async () => {
    samples++;
    return new Map([['video', { type: 'inbound-rtp', kind: 'video', framesDecoded: 1 }]]);
  };
  await Promise.all([f.internal.checkReceiver(f.route), f.internal.checkReceiver(f.route)]);
  const previous = samples;
  f.at(20_000);
  await f.internal.checkReceiver(f.route);
  assert.equal(samples, previous);
  assert.equal(f.messages[0]?.kind, 'ready');
});

test('a completed native frame check cannot resurrect a closed receiver', async (context) => {
  const f = receiverFixture(context);
  let resolve!: (stats: Map<string, unknown>) => void;
  f.pc.getStats = () =>
    new Promise((r) => {
      resolve = r;
    });
  const pending = f.internal.checkReceiver(f.route);
  f.native.stop('screen', 'peer');
  resolve(new Map([['video', { type: 'inbound-rtp', kind: 'video', framesDecoded: 1 }]]));
  await pending;
  assert.equal(f.messages.length, 0);
  assert.equal(f.internal.incoming.size, 0);
});

test('native statistics skip pending creation and ignore samples retired during IPC', async (context) => {
  const pending: Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  const calls: string[] = [];
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: (command: string) => {
          calls.push(command);
          return new Promise((resolve, reject) => pending.push({ resolve, reject }));
        },
      },
    },
  });
  context.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as any).window;
  });
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
  });
  const internal = native as any;
  const route = {
    id: 'route',
    peer: 'peer',
    descriptor: { id: 'screen' },
    source: { feedbackToken: 'token' },
    answered: false,
  };
  internal.outgoing.set('peer/screen', route);
  assert.deepEqual(await native.senderStats('screen'), []);
  assert.deepEqual(calls, []);
  route.answered = true;
  Object.assign(route, { ready: true });
  const sampling = native.senderStats('screen');
  assert.deepEqual(calls, ['get_native_video_stats']);
  internal.outgoing.clear();
  pending[0].reject('Native route no longer exists');
  assert.deepEqual(await sampling, []);
  internal.outgoing.set('peer/screen', route);
  const invalid = native.senderStats('screen');
  pending[1].reject('Native route token mismatch');
  await assert.rejects(invalid, (error) => error === 'Native route token mismatch');
  internal.outgoing.clear();
  native.close();
});

test('pending native offer replays its route and ICE history until answered, then stops', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let answers = 0,
    ready = 0;
  let acknowledge!: () => void;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: (command: string) => {
          if (command === 'answer_native_video') {
            answers++;
            return new Promise<void>((resolve) => {
              acknowledge = resolve;
            });
          }
          return Promise.resolve();
        },
      },
    },
  });
  context.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as any).window;
  });
  const messages: any[] = [];
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: (_peer, signal) => messages.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    ready: () => ready++,
  });
  const internal = native as any;
  const route = {
    id: 'route',
    peer: 'peer',
    descriptor: { id: 'screen' },
    source: { feedbackToken: 'token' },
    started: performance.now(),
    offered: false,
    answered: false,
    candidates: [],
    localCandidates: [{ candidate: 'candidate:fixture' }],
    offer: { id: 'route', mediaId: 'screen', kind: 'offer', sdp: 'v=0' },
    timer: setTimeout(() => {}, 15000),
  };
  internal.outgoing.set('peer/screen', route);
  context.after(() => native.close());
  internal.sendOffer(route);
  context.mock.timers.tick(1500);
  assert.deepEqual(
    messages.map((message) => message.kind),
    ['offer', 'ice', 'offer', 'ice'],
  );
  assert.ok(messages.every((message) => message.id === 'route'));
  const answer = { id: 'route', mediaId: 'screen', kind: 'answer', sdp: 'v=0' };
  const answering = native.signal('peer', answer);
  await native.signal('peer', answer);
  assert.equal(answers, 1, 'Retransmitted answers must not enter native negotiation twice');
  acknowledge();
  await answering;
  assert.equal(native.sending('peer', 'screen'), false, 'An SDP answer alone must not retire browser video');
  await native.signal('peer', { id: 'route', mediaId: 'screen', kind: 'ready' });
  await native.signal('peer', { id: 'route', mediaId: 'screen', kind: 'ready' });
  assert.equal(ready, 1);
  assert.equal(native.sending('peer', 'screen'), true);
  context.mock.timers.tick(20_000);
  assert.equal(messages.length, 4);
});

test('duplicate native offer resends the existing answer without replacing the receiver', async (context) => {
  const f = receiverFixture(context);
  Object.assign(f.pc, { localDescription: { type: 'answer', sdp: 'v=0' } });
  await f.native.signal('peer', {
    id: 'remote-route',
    mediaId: 'screen',
    kind: 'offer',
    sdp: 'v=0',
    descriptor: { id: 'screen', kind: 'screen', label: 'Screen', videoTrackId: 'track', fps: 60, bitrate: 8000 },
  });
  assert.equal(f.messages[0]?.kind, 'answer');
  assert.equal(f.internal.incoming.get('peer/screen'), f.route);
  assert.equal(f.pc.connectionState, 'connecting');
});

test('native negotiation probes privately and hands off only after a decoded frame', async (context) => {
  const original = {
    MediaStream: globalThis.MediaStream,
    RTCPeerConnection: globalThis.RTCPeerConnection,
    document: globalThis.document,
  };
  let decoded = 0,
    received = 0,
    paused = 0;
  const track = { kind: 'video', readyState: 'live', id: 'video' };
  const probes: any[] = [],
    messages: any[] = [];
  class Stream {
    tracks: unknown[];
    constructor(tracks: unknown[]) {
      this.tracks = tracks;
    }
  }
  class Connection {
    connectionState = 'connected';
    iceConnectionState = 'connected';
    localDescription: unknown;
    ontrack?: (event: unknown) => void;
    async setRemoteDescription() {
      this.ontrack?.({ track });
    }
    async createAnswer() {
      return { type: 'answer', sdp: 'v=0' };
    }
    async setLocalDescription(description: unknown) {
      this.localDescription = description;
    }
    async getStats() {
      return new Map([['video', { type: 'inbound-rtp', kind: 'video', framesDecoded: decoded }]]);
    }
    close() {
      this.connectionState = 'closed';
    }
    getReceivers() {
      return [];
    }
  }
  Object.assign(globalThis, {
    MediaStream: Stream,
    RTCPeerConnection: Connection,
    document: {
      createElement: () => {
        const probe = { srcObject: null, play: async () => {}, pause: () => paused++ };
        probes.push(probe);
        return probe;
      },
    },
  });
  context.after(() => Object.assign(globalThis, original));
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    permitted: () => true,
    send: (_peer, signal) => messages.push(signal),
    receive: () => received++,
    fallback: () => {},
  });
  context.after(() => native.close());
  await native.signal('peer', {
    id: 'route',
    mediaId: 'screen',
    kind: 'offer',
    sdp: 'v=0',
    descriptor: { id: 'screen', kind: 'screen', label: 'Screen', videoTrackId: 'video', fps: 60, bitrate: 8000 },
  });
  const internal = native as any,
    route = internal.incoming.get('peer/screen');
  assert.equal(probes.length, 1);
  assert.ok(probes[0].srcObject, 'The probe consumes the native track before decode can begin');
  await internal.checkReceiver(route);
  assert.equal(received, 0, 'An SDP track must not replace browser playback');
  assert.equal(native.receiving('peer', 'screen'), false);
  decoded = 1;
  await internal.checkReceiver(route);
  assert.equal(received, 1);
  assert.equal(native.receiving('peer', 'screen'), true);
  assert.equal(messages.at(-1).kind, 'ready');
  assert.equal(probes[0].srcObject, null);
  assert.equal(paused, 1);
});

test('forceRestart dispatches a fresh native route while respecting blocked peers and async rtc config', async (context) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousPc = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  const offerIceCounts: number[] = [];
  let closedIds: string[] = [];
  let createdOfferCount = 0;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: any) => {
          if (command === 'create_native_video_offer') {
            createdOfferCount++;
            offerIceCounts.push(args.iceServers?.length ?? 0);
            return 'v=0';
          }
          if (command === 'close_native_video') {
            closedIds.push(args.id);
          }
          return undefined;
        },
        transformCallback: () => 0,
      },
    },
  });
  let rtcCalls = 0;
  const messages: any[] = [];
  const native = new NativeVideoTransport({
    rtc: async () => {
      rtcCalls++;
      return { iceServers: [{ urls: `stun:example-${rtcCalls}.invalid:3478` }] };
    },
    send: (_peer, signal) => messages.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
  });
  (native as any).listening = Promise.resolve();
  context.after(() => {
    native.close();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as any).window;
    if (previousPc) Object.defineProperty(globalThis, 'RTCPeerConnection', previousPc);
    else delete (globalThis as any).RTCPeerConnection;
  });

  const track = { id: 'track-1', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture-1', feedbackToken: 'tok-1' });
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const desc = {
    id: 'screen',
    kind: 'screen' as const,
    label: 'Screen',
    videoTrackId: 'track-1',
    fps: 60,
    bitrate: 8000,
  };

  assert.equal(native.dispatch('peer', stream, desc), true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const firstId = (native as any).outgoing.get('peer/screen').id;
  assert.equal(createdOfferCount, 1);
  assert.deepEqual(offerIceCounts, [1]);

  // Same track without forceRestart reuses existing route; with forceRestart replaces it.
  assert.equal(native.dispatch('peer', stream, desc), true);
  assert.equal((native as any).outgoing.get('peer/screen').id, firstId);
  assert.equal(native.dispatch('peer', stream, desc, true), true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const secondId = (native as any).outgoing.get('peer/screen').id;
  assert.notEqual(secondId, firstId);
  assert.equal(closedIds.includes(firstId), true);
  assert.equal(createdOfferCount, 2);
  assert.equal(rtcCalls, 2);

  // Blocked routes remain blocked even when forceRestart is true.
  (native as any).blocked.add('peer/screen');
  assert.equal(native.dispatch('peer', stream, desc, true), false);
});

test('native receiver extends deadline while document is hidden and hands off after decoded frame', async (context) => {
  const f = receiverFixture(context);
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let hidden = true;
  let decoded = 0;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { hidden: true },
  });
  Object.defineProperty(globalThis.document, 'hidden', { get: () => hidden });
  context.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else delete (globalThis as any).document;
  });

  f.pc.connectionState = 'connected';
  f.pc.getStats = async () =>
    new Map([['video', { type: 'inbound-rtp', kind: 'video', framesReceived: 12, framesDecoded: decoded }]]);
  await f.internal.checkReceiver(f.route);
  f.at(7000);
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages.length, 0, 'Hidden window receiving RTP frames defers probe rejection');
  assert.equal(f.pc.connectionState, 'connected');

  hidden = false;
  decoded = 1;
  await f.internal.checkReceiver(f.route);
  assert.equal(f.messages[0]?.kind, 'ready');
});

test('native receiver rejects a TURN-relayed native route when the main room route is direct', async (context) => {
  const relayStats = new Map<string, unknown>([
    ['local', { id: 'local', type: 'local-candidate', candidateType: 'srflx' }],
    ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'relay' }],
    [
      'pair',
      {
        id: 'pair',
        type: 'candidate-pair',
        selected: true,
        nominated: true,
        state: 'succeeded',
        localCandidateId: 'local',
        remoteCandidateId: 'remote',
      },
    ],
    ['video', { type: 'inbound-rtp', kind: 'video', framesReceived: 10, framesDecoded: 10 }],
  ]);
  const directStats = new Map<string, unknown>([
    ['local', { id: 'local', type: 'local-candidate', candidateType: 'srflx' }],
    ['remote', { id: 'remote', type: 'remote-candidate', candidateType: 'srflx' }],
    [
      'pair',
      {
        id: 'pair',
        type: 'candidate-pair',
        selected: true,
        nominated: true,
        state: 'succeeded',
        localCandidateId: 'local',
        remoteCandidateId: 'remote',
      },
    ],
    ['video', { type: 'inbound-rtp', kind: 'video', framesReceived: 10, framesDecoded: 10 }],
  ]);

  // 1. Native uses relay while main route is direct -> reject immediately into direct fallback.
  let mainDirect = true;
  const messages1: any[] = [];
  const native1 = new NativeVideoTransport({
    rtc: () => ({}),
    send: (_peer, signal) => messages1.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    isMainRouteDirect: async () => mainDirect,
  });
  context.after(() => native1.close());
  const pc1 = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    getStats: async () => relayStats,
    close() {
      this.connectionState = 'closed';
    },
  };
  const route1 = {
    id: 'r1',
    peer: 'peer',
    descriptor: { id: 'screen' },
    pc: pc1,
    started: 0,
    timer: setInterval(() => {}, 60_000),
  };
  (native1 as any).incoming.set('peer/screen', route1);
  await (native1 as any).checkReceiver(route1);
  assert.equal(messages1[0]?.kind, 'reject');
  assert.equal(messages1[0]?.reason, 'native_relay_when_main_direct');
  assert.equal(pc1.connectionState, 'closed');
  assert.equal(native1.isBlocked('peer', 'screen'), false, 'a route failure leaves room for a sender retry');

  // 2. Native uses relay when main route is NOT direct -> keep native relay route.
  mainDirect = false;
  const messages2: any[] = [];
  const native2 = new NativeVideoTransport({
    rtc: () => ({}),
    send: (_peer, signal) => messages2.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    isMainRouteDirect: async () => mainDirect,
  });
  context.after(() => native2.close());
  const pc2 = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    getStats: async () => relayStats,
    close() {
      this.connectionState = 'closed';
    },
  };
  const route2 = {
    id: 'r2',
    peer: 'peer',
    descriptor: { id: 'screen' },
    pc: pc2,
    started: 0,
    timer: setInterval(() => {}, 60_000),
  };
  (native2 as any).incoming.set('peer/screen', route2);
  await (native2 as any).checkReceiver(route2);
  assert.equal(messages2[0]?.kind, 'ready');
  assert.equal(pc2.connectionState, 'connected');

  // 3. Native uses direct while main route is direct -> keep native direct route.
  mainDirect = true;
  const messages3: any[] = [];
  const native3 = new NativeVideoTransport({
    rtc: () => ({}),
    send: (_peer, signal) => messages3.push(signal),
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    isMainRouteDirect: async () => mainDirect,
  });
  context.after(() => native3.close());
  const pc3 = {
    connectionState: 'connected',
    iceConnectionState: 'connected',
    getStats: async () => directStats,
    close() {
      this.connectionState = 'closed';
    },
  };
  const route3 = {
    id: 'r3',
    peer: 'peer',
    descriptor: { id: 'screen' },
    pc: pc3,
    started: 0,
    timer: setInterval(() => {}, 60_000),
  };
  (native3 as any).incoming.set('peer/screen', route3);
  await (native3 as any).checkReceiver(route3);
  assert.equal(messages3[0]?.kind, 'ready');
  assert.equal(pc3.connectionState, 'connected');
});

test('a native route failure keeps browser video and retries native in the background until it takes over', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const track = { id: 'retry-track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const descriptor = {
    id: 'screen',
    kind: 'screen' as const,
    label: 'Screen',
    videoTrackId: 'retry-track',
    fps: 60,
    bitrate: 15000,
  };
  let fallbacks = 0;
  const ready: string[] = [];
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => fallbacks++,
    ready: (_peer, mediaId) => ready.push(mediaId),
    media: () => ({ stream, descriptor }),
  });
  context.after(() => native.close());
  const internal = native as any;
  const attempts: number[] = [];
  internal.startRoute = (_peer: string, _descriptor: unknown, _source: unknown, _track: unknown, attempt: number) =>
    attempts.push(attempt);
  const route = (id: string, attempt: number) => ({
    id,
    peer: 'peer',
    descriptor,
    source: { sessionId: 'capture', feedbackToken: 'token' },
    track,
    attempt,
    offered: true,
    answered: true,
    delayedRelayTimers: [],
    timer: setTimeout(() => {}, 60_000),
  });

  const first = route('first', 0);
  internal.outgoing.set('peer/screen', first);
  internal.fail(first, 'receiver_rejected', 'native_relay_when_main_direct');
  assert.equal(fallbacks, 1, 'browser video starts at once');
  assert.equal(native.isBlocked('peer', 'screen'), true);
  context.mock.timers.tick(8_000);
  assert.deepEqual(attempts, [1]);

  // A failed retry stays on browser video without publishing it twice, and waits longer.
  const second = route('second', 1);
  internal.outgoing.set('peer/screen', second);
  internal.fail(second, 'receiver_rejected', 'connection_failed');
  assert.equal(fallbacks, 1);
  context.mock.timers.tick(29_000);
  assert.deepEqual(attempts, [1]);
  context.mock.timers.tick(1_000);
  assert.deepEqual(attempts, [1, 2]);

  // A decoded retry unblocks native video so the room retires browser video.
  const third = route('third', 2);
  internal.outgoing.set('peer/screen', third);
  await native.signal('peer', { id: 'third', mediaId: 'screen', kind: 'ready' });
  assert.equal(native.isBlocked('peer', 'screen'), false);
  assert.deepEqual(ready, ['screen']);
});

test('a native route that drops after delivering video brings browser video back and retries', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const track = { id: 'drop-track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const descriptor = { id: 'screen', kind: 'screen' as const, label: 'Screen', videoTrackId: 'drop-track' };
  let fallbacks = 0;
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => fallbacks++,
    media: () => ({ stream, descriptor: descriptor as any }),
  });
  context.after(() => native.close());
  const internal = native as any;
  const attempts: number[] = [];
  internal.startRoute = (...args: unknown[]) => attempts.push(args[4] as number);
  const route = (id: string, attempt: number, readyForMs: number, bridged: boolean) => ({
    id,
    peer: 'peer',
    descriptor,
    source: { sessionId: 'capture', feedbackToken: 'token' },
    track,
    attempt,
    bridged,
    offered: true,
    answered: true,
    ready: true,
    readyAt: performance.now() - readyForMs,
    started: 0,
    delayedRelayTimers: [],
    timer: setTimeout(() => {}, 60_000),
  });

  // A bridged route retired browser video when it took over; losing it must not leave a frozen picture.
  const bridged = route('bridged', 0, 5_000, true);
  internal.outgoing.set('peer/screen', bridged);
  internal.fail(bridged, 'native_sender_failure', 'failed');
  assert.equal(fallbacks, 1, 'browser video returns at once');
  context.mock.timers.tick(8_000);
  assert.deepEqual(attempts, [1], 'an ICE failure on a working route is retried');

  // A retry that took over long ago and then drops starts the retry budget over.
  native.clearBlocked('screen', 'peer');
  const lateDrop = route('late', 3, 120_000, false);
  internal.outgoing.set('peer/screen', lateDrop);
  internal.fail(lateDrop, 'native_sender_failure', 'failed');
  assert.equal(fallbacks, 2);
  context.mock.timers.tick(8_000);
  assert.deepEqual(attempts, [1, 1]);
});

test('native retries stop for non-route failures and when the block is cleared', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const track = { id: 'stop-track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
  const descriptor = { id: 'screen', kind: 'screen' as const, label: 'Screen', videoTrackId: 'stop-track' };
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    media: () => ({ stream, descriptor: descriptor as any }),
  });
  context.after(() => native.close());
  const internal = native as any;
  const attempts: number[] = [];
  internal.startRoute = (...args: unknown[]) => attempts.push(args[4] as number);
  const route = (id: string) => ({
    id,
    peer: 'peer',
    descriptor,
    source: { sessionId: 'capture', feedbackToken: 'token' },
    track,
    attempt: 0,
    offered: true,
    answered: true,
    delayedRelayTimers: [],
    timer: setTimeout(() => {}, 60_000),
  });

  const decoderFailure = route('decoder');
  internal.outgoing.set('peer/screen', decoderFailure);
  internal.fail(decoderFailure, 'receiver_rejected', 'no_video_before_receiver_deadline');
  context.mock.timers.tick(120_000);
  assert.deepEqual(attempts, [], 'decoder failures are not retried');

  native.clearBlocked('screen', 'peer');
  const routeFailure = route('route');
  internal.outgoing.set('peer/screen', routeFailure);
  internal.fail(routeFailure, 'receiver_rejected', 'native_relay_when_main_direct');
  native.clearBlocked('screen', 'peer');
  context.mock.timers.tick(120_000);
  assert.deepEqual(attempts, [], 'a restart that clears the block cancels the pending retry');
});

test('a slow first native route bridges browser video until it decodes; quick routes never do', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const track = { id: 'bridge-track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const source = nativeSenderSource(track)!;
  const descriptor = {
    id: 'screen',
    kind: 'screen' as const,
    label: 'Screen',
    videoTrackId: 'bridge-track',
    fps: 60,
    bitrate: 15000,
  };
  const bridges: string[] = [];
  let fallbacks = 0;
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => fallbacks++,
    ready: () => {},
    bridge: (_peer, mediaId) => bridges.push(mediaId),
  });
  context.after(() => native.close());
  const internal = native as any;
  internal.open = async () => {};
  const start = (attempt: number) => {
    internal.outgoing.delete('peer/screen');
    internal.startRoute('peer', descriptor, source, track, attempt);
    const route = internal.outgoing.get('peer/screen');
    route.answered = true;
    return route;
  };

  const slow = start(0);
  context.mock.timers.tick(2_499);
  assert.deepEqual(bridges, []);
  context.mock.timers.tick(1);
  assert.deepEqual(bridges, ['screen']);
  assert.equal(native.bridging('peer', 'screen'), true);
  await native.signal('peer', { id: slow.id, mediaId: 'screen', kind: 'ready' });
  assert.equal(native.bridging('peer', 'screen'), false, 'decoded native video retires the bridge');

  const quick = start(0);
  context.mock.timers.tick(1_000);
  await native.signal('peer', { id: quick.id, mediaId: 'screen', kind: 'ready' });
  context.mock.timers.tick(5_000);
  assert.deepEqual(bridges, ['screen'], 'a quick route never starts the browser encoder');

  const failed = start(0);
  context.mock.timers.tick(2_500);
  internal.fail(failed, 'receiver_rejected', 'no_video_before_receiver_deadline');
  assert.equal(fallbacks, 0, 'a bridged route already has browser video');

  native.clearBlocked();
  start(1);
  context.mock.timers.tick(5_000);
  assert.equal(bridges.length, 2, 'retries run beside browser video and never bridge');
});

test('a receiver repeats its decoded notice a few times and then stops', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = receiverFixture(context);
  f.pc.getStats = async () => new Map([['video', { type: 'inbound-rtp', kind: 'video', framesDecoded: 1 }]]);
  await f.internal.checkReceiver(f.route);
  for (let step = 0; step < 20; step++) context.mock.timers.tick(1_000);
  const notices = f.messages.length;
  assert.ok(notices > 1);
  assert.ok(f.messages.every((message) => message.kind === 'ready'));
  context.mock.timers.tick(60_000);
  assert.equal(f.messages.length, notices, 'notices stop by themselves');
});

test('decoded video reported before the answer is registered still confirms the native route', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let registered!: () => void;
  const original = (globalThis as any).window;
  (globalThis as any).window = {
    __TAURI_INTERNALS__: {
      invoke: (command: string) =>
        command === 'answer_native_video' ? new Promise<void>((resolve) => (registered = resolve)) : Promise.resolve(),
    },
  };
  context.after(() => ((globalThis as any).window = original));
  const track = { id: 'early-track', readyState: 'live', kind: 'video' } as MediaStreamTrack;
  const ready: string[] = [];
  const attempts: number[] = [];
  registerNativeSenderSource(track, { sessionId: 'capture', feedbackToken: 'token' });
  const descriptor = { id: 'screen', kind: 'screen', label: 'Screen', videoTrackId: 'early-track' } as any;
  const native = new NativeVideoTransport({
    rtc: () => ({}),
    send: () => {},
    permitted: () => true,
    receive: () => {},
    fallback: () => {},
    ready: (_peer, mediaId) => ready.push(mediaId),
    media: () => ({ stream: { getVideoTracks: () => [track] } as unknown as MediaStream, descriptor }),
  });
  context.after(() => native.close());
  const internal = native as any;
  internal.startRoute = (...args: unknown[]) => attempts.push(args[4] as number);
  const route = {
    id: 'route',
    peer: 'peer',
    descriptor,
    source: { sessionId: 'capture', feedbackToken: 'token' },
    track,
    attempt: 0,
    offered: true,
    answered: false,
    candidates: [],
    localCandidates: [],
    delayedRelayTimers: [],
    started: 0,
    timer: setTimeout(() => {}, 60_000),
  };
  internal.outgoing.set('peer/screen', route);
  const answer = native.signal('peer', { id: 'route', mediaId: 'screen', kind: 'answer', sdp: 'v=0' });
  await native.signal('peer', { id: 'route', mediaId: 'screen', kind: 'ready' });
  assert.equal(native.sending('peer', 'screen'), false);
  registered();
  await answer;
  assert.equal(native.sending('peer', 'screen'), true);
  await native.signal('peer', { id: 'route', mediaId: 'screen', kind: 'ready' });
  assert.deepEqual(ready, ['screen'], 'repeated notices hand over once');

  // Without any confirmation the sender retries instead of staying on browser video.
  const lost = { ...route, id: 'lost', answered: true, ready: false, decoded: false };
  internal.outgoing.set('peer/screen', lost);
  internal.fail(lost, 'first_video_timeout');
  context.mock.timers.tick(8_000);
  assert.deepEqual(attempts, [1]);
});
