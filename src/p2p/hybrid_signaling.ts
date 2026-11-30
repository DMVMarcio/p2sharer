import type { MqttClient } from 'mqtt';
import { createTopicStrategy, toJson } from '@trystero-p2p/core';
import { connectedMqttClient, publishMqttTopic, subscribeMqttTopic } from './mqtt_signaling.ts';
import { acquireNostrRelay, publishNostrTopic, subscribeNostrTopic, type NostrRelay } from './nostr_relays.ts';

type HybridRelay = { kind: 'mqtt'; client: MqttClient } | { kind: 'nostr'; relay: NostrRelay };

export interface HybridRelayConfig {
  urls: string[];
  /** Subset of `urls` that are Nostr relays; the rest are MQTT brokers. */
  nostrUrls: string[];
  redundancy?: number;
}

/**
 * Signals on MQTT brokers and Nostr relays at the same time. Peers that reach the room
 * through either network (including older clients that failed over to Nostr only) see
 * each other, so one broker outage no longer splits a room into two signaling realms.
 * Trystero already deduplicates the same announce or offer arriving over several relays.
 */
export const joinHybridRoom = createTopicStrategy<HybridRelay>({
  init: (config) => {
    const relayConfig = config.relayConfig as unknown as HybridRelayConfig | undefined;
    const nostrUrls = new Set(relayConfig?.nostrUrls ?? []);
    return (relayConfig?.urls ?? []).map((url) =>
      nostrUrls.has(url)
        ? acquireNostrRelay(url).then((relay): HybridRelay => ({ kind: 'nostr', relay }))
        : connectedMqttClient(url).then((client): HybridRelay => ({ kind: 'mqtt', client })),
    );
  },
  subscribeTopic: (relay, topic, onMessage) =>
    relay.kind === 'mqtt'
      ? subscribeMqttTopic(relay.client, topic, onMessage)
      : subscribeNostrTopic(relay.relay, topic, onMessage),
  publishTopic: (relay, topic, message, context) =>
    relay.kind === 'mqtt'
      ? publishMqttTopic(relay.client, topic, message)
      : publishNostrTopic(relay.relay, topic, typeof message === 'string' ? message : toJson(message), context?.kind),
});
