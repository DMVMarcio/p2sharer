import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishNostrTopic, type NostrRelay } from '../../src/p2p/nostr_relays.ts';

function fakeRelay(sent: string[]): NostrRelay {
  return { socket: { send: (data: string) => sent.push(data) } as NostrRelay['socket'], subscriptions: new Map() };
}

test('relays share one signed event and Nostr announcements are spaced out', async () => {
  const first: string[] = [];
  const second: string[] = [];
  const relayA = fakeRelay(first);
  const relayB = fakeRelay(second);
  await publishNostrTopic(relayA, 'room-topic', '{"peerId":"a"}', 'announce', 1_000);
  await publishNostrTopic(relayB, 'room-topic', '{"peerId":"a"}', 'announce', 1_000);
  assert.equal(first.length, 1);
  assert.equal(first[0], second[0], 'both relays receive the same signed event');
  const [type, event] = JSON.parse(first[0]!);
  assert.equal(type, 'EVENT');
  assert.deepEqual(event.tags, [['x', 'room-topic']]);

  await publishNostrTopic(relayA, 'room-topic', '{"peerId":"a"}', 'announce', 6_333);
  assert.equal(first.length, 1, 'a periodic announcement within 20s is skipped on Nostr');
  await publishNostrTopic(relayA, 'peer-topic', '{"offer":"x"}', 'signal', 6_333);
  assert.equal(first.length, 2, 'signals are never throttled');
  await publishNostrTopic(relayA, 'room-topic', '{"peerId":"a"}', 'announce', 21_001);
  assert.equal(first.length, 3, 'announcements resume after the interval');
});
