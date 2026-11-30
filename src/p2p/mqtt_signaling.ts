import mqtt, { type MqttClient } from 'mqtt';
import { createRelayManager, createTopicStrategy, getRelays, toJson } from '@trystero-p2p/core';

// Public brokers drop idle WebSockets quickly; a 20s keep-alive keeps the socket and
// its health status honest, and a slower reconnect avoids hammering a failing broker.
const MQTT_CLIENT_OPTIONS = { connectTimeout: 7000, keepalive: 20, reconnectPeriod: 4000 } as const;

const relayManager = createRelayManager<MqttClient>(
  (client) => (client as unknown as { stream?: { socket?: WebSocket } }).stream?.socket,
);
const messageHandlers = relayManager.scoped();
const subscriptionRefs = relayManager.scoped();
const clients = new Map<string, MqttClient>();

function brokerHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown broker';
  }
}

/**
 * Returns the single shared MQTT client for a broker. Trystero signaling, the relay
 * health watchdog and presence re-announcement all use it, so each broker costs one
 * WebSocket instead of one per consumer.
 */
export function acquireMqttClient(url: string): MqttClient {
  return relayManager.register(url, () => {
    const client = mqtt.connect(url, MQTT_CLIENT_OPTIONS);
    clients.set(url, client);
    const handlers = messageHandlers.forKey(url) as Record<string, (topic: string, data: string) => void>;
    let reportedFailure = false;
    client.on('message', (topic, buffer) => handlers[topic]?.(topic, buffer.toString()));
    client.on('connect', () => {
      reportedFailure = false;
    });
    // Unreachable public brokers are expected; report each outage once instead of every retry.
    client.on('error', (error) => {
      if (reportedFailure) return;
      reportedFailure = true;
      console.warn(`[SignalingManager] MQTT broker ${brokerHost(url)} unavailable: ${error?.message ?? error}`);
    });
    return client;
  });
}

export function getSharedMqttClient(url: string): MqttClient | undefined {
  return clients.get(url);
}

export const getMqttRelaySockets = relayManager.getSockets;

/** Resolves the shared client for a broker once it is connected. */
export function connectedMqttClient(url: string): Promise<MqttClient> {
  const client = acquireMqttClient(url);
  return client.connected
    ? Promise.resolve(client)
    : new Promise<MqttClient>((resolve) => client.once('connect', () => resolve(client)));
}

export function subscribeMqttTopic(
  client: MqttClient,
  topic: string,
  onMessage: (topic: string, data: string) => void,
): () => void {
  const handlers = messageHandlers.forRelay(client) as Record<string, (topic: string, data: string) => void>;
  const refs = subscriptionRefs.forRelay(client) as Record<string, number>;
  const handler = (incomingTopic: string, data: string) => onMessage(incomingTopic, data);
  handlers[topic] = handler;
  refs[topic] = (refs[topic] ?? 0) + 1;
  if (refs[topic] === 1) client.subscribe(topic);
  return () => {
    refs[topic] = Math.max(0, (refs[topic] ?? 1) - 1);
    if (refs[topic] === 0) {
      client.unsubscribe(topic);
      delete refs[topic];
    }
    if (handlers[topic] === handler) delete handlers[topic];
  };
}

export function publishMqttTopic(client: MqttClient, topic: string, message: unknown): void {
  client.publish(topic, typeof message === 'string' ? message : toJson(message));
}

export const joinMqttRoom = createTopicStrategy<MqttClient>({
  init: (config) => getRelays(config, [], 4).map(connectedMqttClient),
  subscribeTopic: (client, topic, onMessage) => subscribeMqttTopic(client, topic, onMessage),
  publishTopic: (client, topic, message) => publishMqttTopic(client, topic, message),
});
