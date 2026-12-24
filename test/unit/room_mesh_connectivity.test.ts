import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GroupRoomManager } from '../../src/p2p/group_room.ts';
import { PeerTracker } from '../../src/p2p/peer_tracker.ts';
import { signalingManager } from '../../src/p2p/signaling_manager.ts';

type MockAction = {
  onMessage?: (data: any, context: { peerId: string }) => void;
  send: (data: unknown, options?: unknown) => Promise<void>;
};

function mockRoom() {
  const actions = new Map<string, MockAction>();
  return {
    actions,
    room: {
      makeAction(name: string): MockAction {
        const action = { send: async () => {} };
        actions.set(name, action);
        return action;
      },
      getPeers: () => ({}),
      leave: async () => {},
      onPeerJoin: (_peerId: string) => {},
      onPeerLeave: (_peerId: string) => {},
      onPeerStream: (_stream: MediaStream, _peerId: string) => {},
    },
  };
}

function callbacks() {
  return {
    onStreamsUpdate: () => {},
    onSlotsUpdate: () => {},
    onChat: () => {},
    onChatHistory: () => {},
    onPeersUpdate: () => {},
    onStatusChange: () => {},
  };
}

test('a banner offer negotiates binary transfer before any avatar offer arrives', async () => {
  const mock = mockRoom();
  const manager = new GroupRoomManager('Viewer', 'profile-capability-fixture', '', false);
  const internal = manager as any;
  internal.room = mock.room;
  mock.room.getPeers = () => ({ peer: {} });
  internal.bindRoomActions();
  internal.peerTracker.receivePeerExchange('peer', true);
  const requests: any[] = [];
  mock.actions.get('profile_banner_v1')!.send = async (packet) => {
    requests.push(packet);
  };
  try {
    await mock.actions.get('profile_banner_v1')!.onMessage!(
      {
        kind: 'offer',
        binary: true,
        hash: '5'.repeat(64),
        size: 4,
        color: '#123456',
        bannerEnabled: true,
        bannerBlur: false,
      },
      { peerId: 'peer' },
    );
    const request = requests.find((packet) => packet.kind === 'request');
    assert.ok(request);
    assert.equal(request.binary, true);
  } finally {
    internal.profileTransfer.close();
    internal.bannerTransfer.close();
    internal.nativeVideo.close();
    internal.room = null;
  }
});

test('a direct handshake does not erase the known creator role', () => {
  const tracker = new PeerTracker();
  tracker.receivePeerExchange('creator-peer', false, 'Creator', true, 1);
  tracker.receivePeerExchange('creator-peer', true);
  tracker.addPeer('creator-peer', 'Creator', true, 1);
  tracker.receivePeerExchange('creator-peer', true);
  assert.equal(tracker.isPeerCreator('creator-peer'), true);
});

test('silent room connections survive ICE recovery and continue accepting presence', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  const connections: Record<string, any> = {
    recovering: { connectionState: 'disconnected', iceConnectionState: 'disconnected' },
    completed: { connectionState: 'connecting', iceConnectionState: 'completed' },
    failed: { connectionState: 'failed', iceConnectionState: 'failed' },
  };
  mock.room.getPeers = () => connections;
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  signalingManager.reannounce = async () => {};
  const left: string[] = [];
  const manager = new GroupRoomManager('Viewer', 'heartbeat-recovery-fixture', '', true);
  try {
    await manager.join({ ...callbacks(), onPeerLeft: (id) => left.push(id) });
    const presence = mock.actions.get('presence')!.onMessage!;
    for (const id of Object.keys(connections)) {
      mock.room.onPeerJoin(id);
      presence({ username: id }, { peerId: id });
    }
    for (let tick = 0; tick < 13; tick++) context.mock.timers.tick(2000);
    assert.deepEqual(
      manager
        .getConnectedPeers()
        .map((peer) => peer.id)
        .sort(),
      ['completed', 'recovering'],
    );
    assert.deepEqual(left, ['failed'], 'terminal connections still retire normally');
    connections.recovering.connectionState = 'connected';
    connections.recovering.iceConnectionState = 'connected';
    presence({ username: 'Recovered participant' }, { peerId: 'recovering' });
    assert.equal(
      manager.getConnectedPeers().find((peer) => peer.id === 'recovering')?.username,
      'Recovered participant',
      'same-edge presence must remain authorized after a heartbeat gap',
    );
    delete connections.recovering;
    mock.room.onPeerLeave('recovering');
    assert.deepEqual(left, ['failed', 'recovering'], 'transport-confirmed departures remain immediate');
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});

test('a stalled local event loop gets time to drain presence before pruning absent peers', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  signalingManager.reannounce = async () => {};
  const manager = new GroupRoomManager('Viewer', 'heartbeat-stall-fixture', '', true);
  const left: string[] = [];
  try {
    await manager.join({ ...callbacks(), onPeerLeft: (id) => left.push(id) });
    const presence = mock.actions.get('presence')!.onMessage!;
    for (const id of ['recovering', 'gone']) {
      mock.room.onPeerJoin(id);
      presence({ username: id }, { peerId: id });
    }
    // Advance the clock without running queued intervals, as during CPU starvation/suspend.
    context.mock.timers.setTime(130000);
    context.mock.timers.tick(2000);
    assert.equal(manager.getConnectedPeers().length, 2, 'local scheduler delay is not remote departure evidence');
    presence({ username: 'Recovered' }, { peerId: 'recovering' });
    for (let tick = 0; tick < 12; tick++) context.mock.timers.tick(2000);
    assert.deepEqual(left, [], 'queued authenticated traffic can restore liveness during the grace period');
    mock.actions.get('peer_ping')!.onMessage!({ t: Date.now() }, { peerId: 'recovering' });
    context.mock.timers.tick(2000);
    assert.deepEqual(left, ['gone'], 'a genuinely absent peer still expires after recovery grace');
    assert.equal(manager.getConnectedPeers()[0]?.id, 'recovering');
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});

test('join and leave notices wait for the direct presence username', async () => {
  const originalJoin = signalingManager.joinRoom;
  const originalLeave = signalingManager.leaveRoom;
  const originalReannounce = signalingManager.reannounce;
  const mock = mockRoom();
  (signalingManager as any).joinRoom = () => mock.room;
  (signalingManager as any).leaveRoom = async () => {};
  (signalingManager as any).reannounce = async () => {};
  const events: string[] = [];
  const manager = new GroupRoomManager('Alice', 'notice-test', '', true);
  try {
    await manager.join({
      ...callbacks(),
      onPeerJoined: (peer) => events.push(`join:${peer.username}`),
      onPeerLeft: (_peerId, username) => events.push(`leave:${username}`),
    });
    mock.room.onPeerJoin('peer-b');
    assert.deepEqual(events, [], 'the WebRTC handshake alone has no real username');

    const presence = mock.actions.get('presence')!.onMessage!;
    presence({ username: '  Bob  ', isCreator: false }, { peerId: 'peer-b' });
    presence({ username: 'Bob', isCreator: false }, { peerId: 'peer-b' });
    assert.deepEqual(events, ['join:Bob'], 'repeated presence must not duplicate the notice');

    mock.room.onPeerLeave('peer-b');
    mock.room.onPeerJoin('peer-c');
    mock.room.onPeerLeave('peer-c');
    assert.deepEqual(events, ['join:Bob', 'leave:Bob'], 'unnamed transient peers produce no synthetic notice');
  } finally {
    await manager.leave();
    (signalingManager as any).joinRoom = originalJoin;
    (signalingManager as any).leaveRoom = originalLeave;
    (signalingManager as any).reannounce = originalReannounce;
  }
});

test('a joiner treats the first peer roster as existing room membership', async () => {
  const originalJoin = signalingManager.joinRoom;
  const originalLeave = signalingManager.leaveRoom;
  const originalReannounce = signalingManager.reannounce;
  const mock = mockRoom();
  (signalingManager as any).joinRoom = () => mock.room;
  (signalingManager as any).leaveRoom = async () => {};
  (signalingManager as any).reannounce = async () => {};
  const notices: Array<{ name: string; initial: boolean }> = [];
  const manager = new GroupRoomManager('Alice', 'roster-test', '', false);
  try {
    await manager.join({
      ...callbacks(),
      onPeerJoined: (peer, initial) => notices.push({ name: peer.username, initial }),
    });
    const presence = mock.actions.get('presence')!.onMessage!;
    const pex = mock.actions.get('peer_exchange')!.onMessage!;

    mock.room.onPeerJoin('host');
    presence({ username: 'Robert', isCreator: true }, { peerId: 'host' });
    assert.deepEqual(notices, [], 'host presence can precede the initial roster');
    pex(
      {
        peers: [
          { peerId: 'host', username: 'Robert', isCreator: true, joinedAt: 1 },
          { peerId: 'other', username: 'NormadM', isCreator: false, joinedAt: 2 },
        ],
      },
      { peerId: 'host' },
    );
    assert.deepEqual(notices, [{ name: 'Robert', initial: true }]);
    assert.equal(manager.getConnectedPeers().find((peer) => peer.id === 'host')?.isCreator, true);

    mock.room.onPeerJoin('other');
    presence({ username: 'NormadM', isCreator: false }, { peerId: 'other' });
    mock.room.onPeerJoin('late');
    presence({ username: 'NewUser', isCreator: false }, { peerId: 'late' });
    assert.deepEqual(notices, [
      { name: 'Robert', initial: true },
      { name: 'NormadM', initial: true },
      { name: 'NewUser', initial: false },
    ]);
  } finally {
    await manager.leave();
    (signalingManager as any).joinRoom = originalJoin;
    (signalingManager as any).leaveRoom = originalLeave;
    (signalingManager as any).reannounce = originalReannounce;
  }
});

test('a settled joiner is told about newcomers that rosters already list', async (context) => {
  context.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  signalingManager.reannounce = async () => {};
  const notices: Array<{ name: string; initial: boolean }> = [];
  const streams: string[] = [];
  const manager = new GroupRoomManager('Alice', 'newcomer-test', '', false);
  try {
    await manager.join({
      ...callbacks(),
      onPeerJoined: (peer, initial) => notices.push({ name: peer.username, initial }),
      onStreamStarted: (peerId) => streams.push(peerId),
    });
    const presence = mock.actions.get('presence')!.onMessage!;
    const pex = mock.actions.get('peer_exchange')!.onMessage!;
    const roster = (id: string, joinedAt: number) => ({
      peers: [{ peerId: id, username: id, isCreator: false, joinedAt }],
    });

    // Alone in the room for a while: the first person to arrive is a newcomer, not a member.
    context.mock.timers.setTime(1_060_000);
    mock.room.onPeerJoin('first');
    presence({ username: 'First', joinedAt: 1_059_000, isStreaming: false }, { peerId: 'first' });
    pex(roster('first', 1_059_000), { peerId: 'first' });
    assert.deepEqual(notices, [{ name: 'First', initial: false }]);

    // Another member's periodic roster lists the next person before they connect here.
    context.mock.timers.setTime(1_120_000);
    pex(roster('second', 1_119_000), { peerId: 'first' });
    mock.room.onPeerJoin('second');
    presence({ username: 'Second', joinedAt: 1_119_000, isStreaming: true }, { peerId: 'second' });
    assert.deepEqual(notices.at(-1), { name: 'Second', initial: false });
    assert.deepEqual(streams, [], 'a transmission already live on arrival did not just start');
    presence({ username: 'First', joinedAt: 1_059_000, isStreaming: true }, { peerId: 'first' });
    assert.deepEqual(streams, ['first']);
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});

test('creator and joiner both advertise so joiners can pair directly', async () => {
  const originalJoin = signalingManager.joinRoom;
  const originalLeave = signalingManager.leaveRoom;
  const originalReannounce = signalingManager.reannounce;
  const configs: any[] = [];
  const rooms = [mockRoom(), mockRoom()];
  let announcements = 0;
  (signalingManager as any).joinRoom = (config: any) => {
    configs.push(config);
    return rooms[configs.length - 1]!.room;
  };
  (signalingManager as any).leaveRoom = async () => {};
  (signalingManager as any).reannounce = async () => {
    announcements++;
  };
  const creator = new GroupRoomManager('Creator', 'room-test', '', true);
  const joiner = new GroupRoomManager('Joiner', 'room-test', '', false);
  try {
    await creator.join(callbacks());
    await joiner.join(callbacks());
    assert.equal(configs[0].passive, false);
    assert.equal(configs[1].passive, false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(announcements >= 2, 'both participants must announce the shared rendezvous');
    const before = announcements;
    await creator.leave();
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.ok(announcements > before, 'a joiner must remain discoverable by other joiners');
  } finally {
    await joiner.leave();
    (signalingManager as any).joinRoom = originalJoin;
    (signalingManager as any).leaveRoom = originalLeave;
    (signalingManager as any).reannounce = originalReannounce;
  }
});

test('PEX reveals a missing third peer and direct handshake promotes it', async () => {
  const originalJoin = signalingManager.joinRoom;
  const originalLeave = signalingManager.leaveRoom;
  const originalReannounce = signalingManager.reannounce;
  const mock = mockRoom();
  const replacement = mockRoom();
  let joins = 0;
  (signalingManager as any).joinRoom = () => (joins++ === 0 ? mock.room : replacement.room);
  (signalingManager as any).leaveRoom = async () => {};
  (signalingManager as any).reannounce = async () => {};
  const manager = new GroupRoomManager('Alice', 'mesh-test', '', true);
  const slotUpdates: string[][] = [];
  try {
    await manager.join({
      ...callbacks(),
      onSlotsUpdate: (slots) => slotUpdates.push(slots.map((slot) => slot.peerId)),
    });
    mock.room.onPeerJoin('peer-b');
    mock.actions.get('peer_exchange')!.onMessage!(
      {
        peers: [{ peerId: 'peer-c', username: 'Carol', isCreator: false, joinedAt: 10 }],
      },
      { peerId: 'peer-b' },
    );
    assert.equal(manager.getConnectedPeers().find((peer) => peer.id === 'peer-c')?.connectionState, 'connecting');
    assert.ok(
      slotUpdates.some((ids) => ids.includes('peer-c')),
      'rumor must appear in the central view immediately',
    );
    const pendingSlot = manager.getAllRoomSlots().find((slot) => slot.peerId === 'peer-c');
    assert.equal(pendingSlot?.connectionState, 'connecting');
    assert.equal(pendingSlot?.stream, null);
    assert.equal(pendingSlot?.isStreaming, false);
    let mediaDispatches = 0;
    (mock.room as any).addStream = () => {
      mediaDispatches++;
    };
    (manager as any).outgoing.stream = { id: 'local-test-stream' };
    manager.sendStreamToPeer('peer-c');
    assert.equal(mediaDispatches, 0, 'PEX rumors must never receive media before direct verification');
    (manager as any).outgoing.stream = null;
    mock.room.onPeerJoin('peer-c');
    assert.equal(manager.getConnectedPeers().find((peer) => peer.id === 'peer-c')?.connectionState, 'connected');
    assert.equal(manager.getAllRoomSlots().find((slot) => slot.peerId === 'peer-c')?.connectionState, 'connected');

    const oldLeave = mock.room.onPeerLeave;
    const oldPex = mock.actions.get('peer_exchange')!.onMessage!;
    await (manager as any).reconnectOnNewTransport();
    replacement.room.onPeerJoin('peer-c');
    oldLeave('peer-c');
    oldPex({ peers: [{ peerId: 'stale-peer', username: 'Stale', joinedAt: 20 }] }, { peerId: 'peer-b' });
    assert.equal(manager.getConnectedPeers().find((peer) => peer.id === 'peer-c')?.connectionState, 'connected');
    assert.equal(
      manager.getConnectedPeers().find((peer) => peer.id === 'stale-peer'),
      undefined,
    );
  } finally {
    await manager.leave();
    (signalingManager as any).joinRoom = originalJoin;
    (signalingManager as any).leaveRoom = originalLeave;
    (signalingManager as any).reannounce = originalReannounce;
  }
});

test('audio-only recovery never restarts a healthy native video route and keeps the recovery cooldown intact', () => {
  const mock = mockRoom();
  const manager = new GroupRoomManager('Host', 'audio-recovery-fixture', '', true);
  const internal = manager as any;
  internal.room = mock.room;
  mock.room.getPeers = () => ({ peer: {} });
  const sent: Array<{ name: string; data: any; options: any }> = [];
  mock.room.makeAction = (name: string) => {
    const action: MockAction = {
      send: async (data, options) => {
        sent.push({ name, data, options });
      },
    };
    mock.actions.set(name, action);
    return action;
  };
  internal.bindRoomActions();
  internal.peerTracker.receivePeerExchange('peer', true);

  try {
    // 1. Sender side: audio-only stream_req must not pass forceRestart=true to native video.
    const dispatchCalls: Array<{ forceRestart: boolean }> = [];
    internal.nativeVideo = {
      isBlocked: () => false,
      sending: () => true,
      recentlyConfirmed: () => false,
      dispatch: (_peer: string, _stream: MediaStream, _desc: unknown, forceRestart: boolean) => {
        dispatchCalls.push({ forceRestart });
        return true;
      },
      close: () => {},
      stop: () => {},
    };
    const audioTrack = { id: 'audio-1', kind: 'audio', readyState: 'live' } as MediaStreamTrack;
    const videoTrack = { id: 'video-1', kind: 'video', readyState: 'live' } as MediaStreamTrack;
    const localStream = {
      id: 'local-screen',
      getTracks: () => [videoTrack, audioTrack],
      getVideoTracks: () => [videoTrack],
      getAudioTracks: () => [audioTrack],
    } as unknown as MediaStream;
    const descriptor = {
      id: 'screen-1',
      kind: 'screen' as const,
      label: 'Screen',
      videoTrackId: 'video-1',
      fps: 60,
      bitrate: 15000,
      hasAudio: true,
    };
    internal.outgoing.entries.set('screen-1', { descriptor, stream: localStream });
    internal.outgoing.stream = localStream;

    mock.actions.get('stream_req')!.onMessage!(
      { request: true, missingVideo: false, missingAudio: true },
      { peerId: 'peer' },
    );
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0].forceRestart, false, 'audio-only recovery must not tear down native video');

    // 2. Viewer side: video-only attach while screen expects audio must keep the 8s recovery cooldown.
    const remoteDesc = {
      id: 'remote-screen',
      kind: 'screen' as const,
      label: 'Remote',
      videoTrackId: 'rv-1',
      fps: 60,
      bitrate: 15000,
      hasAudio: true,
    };
    internal.incoming.descriptors.set('peer', [remoteDesc]);
    internal.incoming.revisions.set('peer', 1);
    internal.incoming.firstSeen.set('peer/remote-screen', Date.now() - 5000);
    internal.lastStreamRecoveryRequests.set('peer', Date.now() - 1000);

    const videoOnlyStream = {
      id: 'native-video-only',
      getTracks: () => [{ id: 'rv-1', kind: 'video', readyState: 'live' }],
      getVideoTracks: () => [{ id: 'rv-1', kind: 'video', readyState: 'live' }],
      getAudioTracks: () => [],
    } as unknown as MediaStream;
    internal.incoming.receive(videoOnlyStream, 'peer', remoteDesc, false);
    assert.ok(
      internal.lastStreamRecoveryRequests.has('peer'),
      'cooldown must remain active while required audio is still missing',
    );

    const beforeReqCount = sent.filter((item) => item.name === 'stream_req').length;
    mock.actions.get('stream_status')!.onMessage!(
      { isStreaming: true, revision: 1, streams: [remoteDesc], timestamp: Date.now() },
      { peerId: 'peer' },
    );
    assert.equal(
      sent.filter((item) => item.name === 'stream_req').length,
      beforeReqCount,
      'manifest heartbeat inside cooldown must not spam stream_req',
    );
  } finally {
    internal.profileTransfer?.close();
    internal.bannerTransfer?.close();
    internal.nativeVideo?.close();
    internal.room = null;
  }
});

test('half-open silent peer transport is closed and pruned after extended silence', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10_000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  let closed = false;
  const connections: Record<string, any> = {
    zombie: {
      connectionState: 'connected',
      iceConnectionState: 'connected',
      createDataChannel: () => ({ readyState: 'open', close() {} }),
      close() {
        closed = true;
        this.connectionState = 'closed';
      },
    },
  };
  mock.room.getPeers = () => connections;
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  signalingManager.reannounce = async () => {};
  const left: string[] = [];
  const manager = new GroupRoomManager('Viewer', 'zombie-prune-fixture', '', true);
  try {
    await manager.join({ ...callbacks(), onPeerLeft: (id) => left.push(id) });
    mock.room.onPeerJoin('zombie');
    mock.actions.get('presence')!.onMessage!({ username: 'Zombie' }, { peerId: 'zombie' });

    // Still alive at 26s (brief spike tolerance).
    for (let tick = 0; tick < 13; tick++) context.mock.timers.tick(2000);
    assert.deepEqual(left, []);
    assert.equal(closed, false);

    // After 46s of total silence, half-open transport is closed and pruned so reconnect can proceed.
    for (let tick = 0; tick < 10; tick++) context.mock.timers.tick(2000);
    assert.equal(closed, true);
    assert.deepEqual(left, ['zombie']);
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});

test('an edge that stays disconnected is re-announced on the broker, immediately after a network change', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 50000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  const connections: Record<string, any> = {
    healthy: { connectionState: 'connecting', iceConnectionState: 'connected' },
    dropped: { connectionState: 'connecting', iceConnectionState: 'connected' },
  };
  mock.room.getPeers = () => connections;
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  const announced: Array<string | undefined> = [];
  signalingManager.reannounce = async (_topic: string, target?: string) => {
    announced.push(target);
  };
  const manager = new GroupRoomManager('Viewer', 'edge-recovery-fixture', '', true);
  try {
    await manager.join(callbacks());
    const presence = mock.actions.get('presence')!.onMessage!;
    for (const id of Object.keys(connections)) {
      mock.room.onPeerJoin(id);
      presence({ username: id }, { peerId: id });
    }
    context.mock.timers.tick(6000);
    announced.length = 0;
    connections.dropped.connectionState = 'disconnected';
    connections.dropped.iceConnectionState = 'disconnected';
    context.mock.timers.tick(4000);
    assert.equal(announced.includes('dropped'), false, 'a short ICE hiccup is left to recover by itself');
    context.mock.timers.tick(6000);
    assert.equal(announced.includes('dropped'), true, 'a prolonged outage re-announces to the affected peer');
    assert.equal(announced.includes('healthy'), false, 'healthy edges are not re-announced');

    connections.dropped.connectionState = 'connecting';
    connections.dropped.iceConnectionState = 'connected';
    context.mock.timers.tick(4000);
    announced.length = 0;
    (signalingManager as any).emitNetworkChange();
    assert.deepEqual(announced, [undefined], 'a network change announces presence at once');
    connections.healthy.connectionState = 'disconnected';
    connections.healthy.iceConnectionState = 'disconnected';
    context.mock.timers.tick(4000);
    assert.equal(
      announced.includes('healthy'),
      true,
      'after a network change a down edge is re-announced without the hiccup delay',
    );
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});

test('participants are tracked through lifecycle stages until they leave', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 90000 });
  const original = {
    join: signalingManager.joinRoom,
    leave: signalingManager.leaveRoom,
    announce: signalingManager.reannounce,
  };
  const mock = mockRoom();
  const connections: Record<string, any> = { alice: { connectionState: 'connecting', iceConnectionState: 'checking' } };
  mock.room.getPeers = () => connections;
  signalingManager.joinRoom = () => mock.room;
  signalingManager.leaveRoom = async () => {};
  signalingManager.reannounce = async () => {};
  const manager = new GroupRoomManager('Viewer', 'lifecycle-fixture', '', true);
  try {
    await manager.join(callbacks());
    context.mock.timers.tick(2000);
    assert.deepEqual(
      manager.getPeerLifecycles().map(({ peerId, stage }) => [peerId, stage]),
      [['alice', 'connecting']],
    );
    connections.alice.iceConnectionState = 'connected';
    mock.room.onPeerJoin('alice');
    mock.actions.get('presence')!.onMessage!({ username: 'Alice' }, { peerId: 'alice' });
    context.mock.timers.tick(2000);
    assert.equal(manager.getPeerLifecycles()[0]?.stage, 'present');
    delete connections.alice;
    mock.room.onPeerLeave('alice');
    context.mock.timers.tick(2000);
    assert.deepEqual(manager.getPeerLifecycles(), []);
  } finally {
    await manager.leave();
    signalingManager.joinRoom = original.join;
    signalingManager.leaveRoom = original.leave;
    signalingManager.reannounce = original.announce;
  }
});
