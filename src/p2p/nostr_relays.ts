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

// Schnorr signing is BigInt-heavy; profiling showed per-relay signing of identical
// announcements was the renderer's largest allocation source. Relays share one signed
// event for the same content, and periodic announcements on Nostr (the backup network)
// are spaced out because MQTT already carries them every few seconds.
const SIGNED_EVENT_TTL_MS = 5_000;
const NOSTR_ANNOUNCE_INTERVAL_MS = 20_000;
const signedEvents = new Map<string, { event: Promise<string>; at: number }>();
const lastAnnounce = new WeakMap<NostrRelay, Map<string, number>>();

function signedEvent(topic: string, content: string, now: number): Promise<string> {
  const key = `${topic}\n${content}`;
  const cached = signedEvents.get(key);
  if (cached && now - cached.at < SIGNED_EVENT_TTL_MS) return cached.event;
  for (const [entry, value] of signedEvents) if (now - value.at >= SIGNED_EVENT_TTL_MS) signedEvents.delete(entry);
  const event = createEvent(topic, content);
  signedEvents.set(key, { event, at: now });
  event.catch(() => signedEvents.delete(key));
  return event;
}

export async function publishNostrTopic(
  relay: NostrRelay,
  topic: string,
  content: string,
  kind?: string,
  now = Date.now(),
): Promise<void> {
  if (kind === 'announce') {
    const announced = lastAnnounce.get(relay) ?? new Map<string, number>();
    lastAnnounce.set(relay, announced);
    if (now - (announced.get(topic) ?? -Infinity) < NOSTR_ANNOUNCE_INTERVAL_MS) return;
    announced.set(topic, now);
  }
  relay.socket.send(await signedEvent(topic, content, now));
}

const lastBeacon = new Map<string, number>();

/**
 * Publishes a presence beacon on every connected hybrid Nostr relay. Beacons repeat
 * every few seconds on MQTT; on Nostr the same topic is sent at most every 20s.
 */
export async function publishOnNostrRelays(urls: string[], topic: string, content: string): Promise<void> {
  const now = Date.now();
  if (now - (lastBeacon.get(topic) ?? -Infinity) < NOSTR_ANNOUNCE_INTERVAL_MS) return;
  lastBeacon.set(topic, now);
  if (lastBeacon.size > 256) lastBeacon.delete(lastBeacon.keys().next().value!);
  const event = await signedEvent(topic, content, now);
  for (const url of urls) {
    const relay = relays.get(url);
    if (relay?.socket.socket?.readyState === 1) relay.socket.send(event);
  }
}

export const getNostrHybridSockets = relayManager.getSockets;
export type { NostrRelay };
