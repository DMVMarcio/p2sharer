import assert from 'node:assert/strict';
import { test } from 'node:test';
import { derivePeerLifecycle, PeerLifecycleTracker, type PeerLifecycleInputs } from '../../src/p2p/peer_lifecycle.ts';

const base: PeerLifecycleInputs = {
  rumored: false,
  transport: 'connected',
  authenticatedRoom: true,
  identified: false,
  admitted: false,
  announced: false,
};

test('authenticated peers advance through identity, admission and presence', () => {
  assert.equal(derivePeerLifecycle({ ...base, transport: 'none', rumored: true })?.stage, 'rumored');
  assert.equal(derivePeerLifecycle({ ...base, transport: 'none' }), null);
  assert.equal(derivePeerLifecycle({ ...base, transport: 'connecting' })?.stage, 'connecting');
  assert.equal(derivePeerLifecycle(base)?.stage, 'connected');
  assert.equal(derivePeerLifecycle({ ...base, identified: true })?.stage, 'identified');
  assert.equal(derivePeerLifecycle({ ...base, identified: true, admitted: true })?.stage, 'admitted');
  assert.equal(derivePeerLifecycle({ ...base, identified: true, admitted: true, announced: true })?.stage, 'present');
  assert.equal(
    derivePeerLifecycle({ ...base, authenticatedRoom: false, announced: true })?.stage,
    'present',
    'open rooms only need presence',
  );
});

test('a lost edge keeps the reached stage and is marked degraded', () => {
  const state = derivePeerLifecycle({
    ...base,
    identified: true,
    admitted: true,
    announced: true,
    transport: 'disconnected',
  });
  assert.deepEqual(state, { stage: 'present', degraded: true });
});

test('the tracker reports transitions with time in state and each stall once', () => {
  const tracker = new PeerLifecycleTracker();
  assert.equal(tracker.observe('a', { stage: 'connected', degraded: false }, 0)?.from, null);
  assert.equal(
    tracker.observe('a', { stage: 'connected', degraded: false }, 1000),
    null,
    'no transition without change',
  );
  const toIdentified = tracker.observe('a', { stage: 'identified', degraded: false }, 2000);
  assert.equal(toIdentified?.elapsedMs, 2000);
  assert.deepEqual(tracker.takeStuck(10_000, 20_000), []);
  assert.deepEqual(
    tracker.takeStuck(22_000, 20_000).map((peer) => peer.peerId),
    ['a'],
  );
  assert.deepEqual(tracker.takeStuck(30_000, 20_000), [], 'a stall is reported once');
  tracker.observe('b', { stage: 'present', degraded: false }, 0);
  tracker.observe('c', { stage: 'admitted', degraded: true }, 0);
  assert.deepEqual(tracker.takeStuck(60_000, 20_000), [], 'present and degraded peers are not stalls');
  assert.equal(tracker.observe('b', null, 61_000)?.to, null);
  assert.deepEqual(tracker.knownPeers().sort(), ['a', 'c']);
});
