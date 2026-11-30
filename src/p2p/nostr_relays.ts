import { createRelayManager, fromJson, genId, makeSocket, strToNum, toJson } from '@trystero-p2p/core';
import { createEvent } from '@trystero-p2p/nostr';

type NostrSocket = ReturnType<typeof makeSocket>;
type TopicHandler = (topic: string, content: string) => void;

interface NostrRelay {
  socket: NostrSocket;
  subscriptions: Map<string, { topic: string; handler: TopicHandler }>;
}

const relayManager = createRelayManager<NostrSocket>((client) => client.socket);
const relays = new Map<string, NostrRelay>();

// Same event kind and `x` tag as @trystero-p2p/nostr, so peers on either adapter meet.
const topicKind = (topic: string) => strToNum(topic, 1e4) + 2e4;
const now = () => Math.floor(Date.now() / 1000);
const subscriptionRequest = (subId: string, topic: string) =>
  toJson(['REQ', subId, { kinds: [topicKind(topic)], since: now(), '#x': [topic] }]);

function relayFor(url: string): NostrRelay {
  const existing = relays.get(url);
  if (existing) return existing;
  const subscriptions = new Map<string, { topic: string; handler: TopicHandler }>();
  const socket = relayManager.register(url, () =>
    makeSocket(
      url,
      (data) => {
        try {
          const [type, subId, event] = fromJson(data) as [string, string, { content?: unknown }];
          if (type !== 'EVENT' || typeof event?.content !== 'string') return;
          const subscription = subscriptions.get(subId);
          subscription?.handler(subscription.topic, event.content);
        } catch {
          // Relays may send notices or malformed frames; signaling ignores them.
        }
      },
      () => {
        subscriptions.forEach(({ topic }, subId) => socket.send(subscriptionRequest(subId, topic)));
      },
    ),
  );
  const relay = { socket, subscriptions };
  relays.set(url, relay);
  return relay;
}

/** Connects (once per URL) to a Nostr relay and resolves when its socket is open. */
export function acquireNostrRelay(url: string): Promise<NostrRelay> {
  const relay = relayFor(url);
  return Promise.resolve(relay.socket.ready).then(() => relay);
}

export function subscribeNostrTopic(relay: NostrRelay, topic: string, handler: TopicHandler): () => void {
  const subId = genId(64);
  relay.subscriptions.set(subId, { topic, handler });
  relay.socket.send(subscriptionRequest(subId, topic));
  return () => {
    if (!relay.subscriptions.delete(subId)) return;
    relay.socket.send(toJson(['CLOSE', subId]));
  };
}

export async function publishNostrTopic(relay: NostrRelay, topic: string, content: string): Promise<void> {
  relay.socket.send(await createEvent(topic, content));
}

/** Publishes on every connected hybrid Nostr relay (used for out-of-band presence beacons). */
export async function publishOnNostrRelays(urls: string[], topic: string, content: string): Promise<void> {
  const event = await createEvent(topic, content);
  for (const url of urls) {
    const relay = relays.get(url);
    if (relay?.socket.socket?.readyState === 1) relay.socket.send(event);
  }
}

export const getNostrHybridSockets = relayManager.getSockets;
export type { NostrRelay };
