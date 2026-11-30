import { selfId as trysteroSelfId } from '@trystero-p2p/core';
import { acquireMqttClient, getMqttRelaySockets, joinMqttRoom } from './mqtt_signaling.ts';
import { joinHybridRoom } from './hybrid_signaling.ts';
import { getNostrHybridSockets, publishOnNostrRelays } from './nostr_relays.ts';
import { getRelaySockets as getNostrRelaySockets, joinRoom as joinNostrRoom } from '@trystero-p2p/nostr';
import { getRelaySockets as getTorrentRelaySockets, joinRoom as joinTorrentRoom } from '@trystero-p2p/torrent';
import type { SignalingStatus, SignalingTransport, TransportStatusInfo } from '../core/types.ts';
import {
  enabledRendezvousUrls,
  loadRendezvousPreferences,
  MAX_RENDEZVOUS_SERVERS_PER_TRANSPORT,
  type RendezvousPreferences,
} from './relay_preferences.ts';
import type { LanRoomConnection } from '../core/room/lan_room.ts';
import { prepareLanSignaling, type LanSignalingRoom } from './lan_signaling.ts';
export { DEFAULT_MQTT_RELAY_URLS } from './relay_preferences.ts';

export interface RoomReconnectionHandler {
  (newTransport: SignalingTransport, previousTransport: SignalingTransport): Promise<void> | void;
}

export interface SignalingFailoverEvent {
  from: SignalingTransport;
  to: SignalingTransport;
  reason: string;
  timestamp: number;
}

export async function computeTrysteroSha1(str: string): Promise<string> {
  try {
    const encoder = new TextEncoder();
    const data = encoder.encode(str);
    const hashBuffer = await crypto.subtle.digest('SHA-1', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(36))
      .join('');
  } catch {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = (hash << 5) - hash + str.charCodeAt(i);
      hash |= 0;
    }
    return Math.abs(hash).toString(36);
  }
}

/**
 * SignalingManager provides resilient multi-transport WebRTC signaling failover.
 * It manages seamless failover across:
 *   1. MQTT (shared broker clients, mqtt_signaling.ts) - Primary low-latency transport (~50-150ms)
 *   2. Nostr (@trystero-p2p/nostr) - Secondary decentralized relay mesh (~200-500ms)
 *   3. WebTorrent (@trystero-p2p/torrent) - Tertiary tracker fallback (~1-3s)
 *
 * An integrated watchdog monitors relay socket health and triggers automatic
 * fallback if public brokers or relays drop connections or stall.
 */
export class SignalingManager {
  private activeTransport: SignalingTransport = 'mqtt';
  private availableTransports: SignalingTransport[] = ['mqtt', 'nostr', 'torrent'];
  private roomPreferences: RendezvousPreferences = loadRendezvousPreferences();
  private statusListeners: Array<(status: SignalingStatus) => void> = [];
  private failoverListeners: Array<(event: SignalingFailoverEvent) => void> = [];
  public failoverHistory: Array<{ from: SignalingTransport; to: SignalingTransport; timestamp: number }> = [];

  // Watchdog state
  private isolatedPreviewRooms = new WeakSet<object>();
  private isolatedProbeRooms = new WeakSet<object>();
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveStalls = 0;
  private maxConsecutiveStalls = 2; // 2 intervals @ 1.5s = 3.0s stall threshold
  private roomJoinedTimestamp = 0;
  private isFailingOver = false;
  private reconnectHandler: RoomReconnectionHandler | null = null;

  // Active room and configuration references
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private activeRoom: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private lastRoomParams: { config: any; topic: string; callbacks?: any } | null = null;
  private directConnectedPeers: Set<string> = new Set();
  private lanRoom: LanSignalingRoom | null = null;

  public async prepareLan(
    connection: LanRoomConnection,
    room: string,
    host: boolean,
    status: (connected: boolean) => void,
  ): Promise<void> {
    this.stopMqttRelayMonitoring();
    this.stopWatchdog();
    this.lanRoom = await prepareLanSignaling(connection, room, host, (connected) => {
      status(connected);
      this.notifyStatusChange();
    });
  }

  // Active MQTT WebSocket probe monitoring
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private monitoredMqttSockets: Map<string, any> = new Map();
  private mqttSocketStatuses: Map<string, { readyState: number; connected: boolean }> = new Map();
  private mqttMonitorDisposers: Map<string, () => void> = new Map();

  constructor() {
    this.setupNetworkEventListeners();
  }

  private networkChangeListeners = new Set<() => void>();

  private setupNetworkEventListeners(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', () => {
        console.log('[SignalingManager] Network online event detected. Probing relay sockets...');
        this.consecutiveStalls = 0;
        this.checkRelayHealth();
        this.emitNetworkChange();
      });

      window.addEventListener('offline', () => {
        console.warn('[SignalingManager] Network offline event detected.');
      });
    }
    // Chromium reports interface switches (Wi-Fi to cable, VPN up/down) without an
    // offline/online pair, so watch the connection type as well.
    const connection =
      typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: EventTarget }).connection : undefined;
    connection?.addEventListener?.('change', () => this.emitNetworkChange());
  }

  private emitNetworkChange(): void {
    this.networkChangeListeners.forEach((listener) => {
      try {
        listener();
      } catch (err) {
        console.error('[SignalingManager] Error in network change listener:', err);
      }
    });
  }

  /** Notifies room managers when the local network path may have changed. */
  public onNetworkChange(listener: () => void): () => void {
    this.networkChangeListeners.add(listener);
    return () => {
      this.networkChangeListeners.delete(listener);
    };
  }

  public getActiveTransport(): SignalingTransport {
    return this.activeTransport;
  }

  public getAvailableTransports(): SignalingTransport[] {
    return [...this.availableTransports];
  }

  public getSelfId(): string {
    return trysteroSelfId;
  }

  public setRoomReconnectionHandler(handler: RoomReconnectionHandler | null): void {
    this.reconnectHandler = handler;
  }

  private startMqttRelayMonitoring(): void {
    this.stopMqttRelayMonitoring();

    enabledRendezvousUrls(this.roomPreferences, 'mqtt').forEach((url) => {
      this.initMqttProbeSocket(url);
    });
  }

  private initMqttProbeSocket(url: string): void {
    // Observe the broker client shared with Trystero instead of opening a second connection.
    const client = acquireMqttClient(url);
    this.monitoredMqttSockets.set(url, client);
    this.mqttSocketStatuses.set(url, {
      readyState: client.connected ? 1 : 0,
      connected: Boolean(client.connected),
    });
    const onConnect = () => {
      this.mqttSocketStatuses.set(url, { readyState: 1, connected: true });
      this.notifyStatusChange();
    };
    const onDisconnected = () => {
      this.mqttSocketStatuses.set(url, { readyState: 3, connected: false });
    };
    client.on('connect', onConnect);
    client.on('close', onDisconnected);
    client.on('offline', onDisconnected);
    client.on('error', onDisconnected);
    this.mqttMonitorDisposers.set(url, () => {
      client.off('connect', onConnect);
      client.off('close', onDisconnected);
      client.off('offline', onDisconnected);
      client.off('error', onDisconnected);
    });
  }

  private stopMqttRelayMonitoring(): void {
    // Shared broker clients stay connected for the signaling adapter; only detach observers.
    this.mqttMonitorDisposers.forEach((dispose) => dispose());
    this.mqttMonitorDisposers.clear();
    this.monitoredMqttSockets.clear();
    this.mqttSocketStatuses.clear();
  }

  /**
   * Synchronously queries active relay sockets for the specified or active transport.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public getRelaySockets(transport: SignalingTransport = this.activeTransport): Record<string, any> {
    if (transport === 'lan')
      return this.lanRoom
        ? {
            lan: { connected: this.lanRoom.relay.connected, readyState: this.lanRoom.relay.connected ? 1 : 3 },
          }
        : {};
    try {
      if (transport === 'mqtt') {
        // The primary transport also signals on Nostr relays; count only those in use.
        const hybridNostr = this.hybridNostrUrls();
        const nostrSockets = Object.fromEntries(
          Object.entries(getNostrHybridSockets() || {}).filter(([url]) => hybridNostr.includes(url)),
        );
        const raw = { ...(getMqttRelaySockets() || {}), ...nostrSockets };
        if (Object.keys(raw).length > 0) {
          return raw;
        }
        const connectedProbes: Record<string, { readyState: number; connected: boolean }> = {};
        for (const [url, status] of this.mqttSocketStatuses.entries()) {
          if (status.connected || status.readyState === 1) {
            connectedProbes[url] = { readyState: 1, connected: true };
          }
        }
        return connectedProbes;
      }
      if (transport === 'nostr') {
        return getNostrRelaySockets() || {};
      }
      if (transport === 'torrent') {
        return getTorrentRelaySockets() || {};
      }
    } catch (err) {
      console.warn(`[SignalingManager] Error retrieving sockets for ${transport}:`, err);
    }
    return {};
  }

  private transportUrls(transport: SignalingTransport): string[] {
    if (transport === 'lan') return [];
    return enabledRendezvousUrls(this.roomPreferences, transport).slice(0, MAX_RENDEZVOUS_SERVERS_PER_TRANSPORT);
  }

  /** Nostr relays that the primary MQTT transport also signals on. */
  private hybridNostrUrls(): string[] {
    return this.transportUrls('nostr');
  }

  /**
   * Computes relay connection statistics for the active or given transport.
   */
  public getRelayStatus(transport: SignalingTransport = this.activeTransport): {
    total: number;
    connected: number;
    ratio: number;
  } {
    const sockets = this.getRelaySockets(transport);
    const urls = Object.keys(sockets);
    const total = urls.length;
    let connected = 0;

    for (const url of urls) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s: any = sockets[url];
      if (s) {
        // WebSocket.OPEN === 1, or client.connected === true
        if (s.readyState === 1 || s.connected === true) {
          connected++;
        }
      }
    }

    const defaultUrlsCount =
      transport === 'lan'
        ? 1
        : this.transportUrls(transport).length + (transport === 'mqtt' ? this.hybridNostrUrls().length : 0);

    const effectiveTotal = Math.max(total, defaultUrlsCount);
    const ratio = effectiveTotal > 0 ? connected / effectiveTotal : 0;

    return {
      total: effectiveTotal,
      connected,
      ratio,
    };
  }

  public getDetailedStatus(): TransportStatusInfo {
    const relay = this.getRelayStatus(this.activeTransport);
    const last = this.failoverHistory[this.failoverHistory.length - 1];
    return {
      activeTransport: this.activeTransport,
      connectedRelays: relay.connected,
      totalRelays: relay.total,
      isFailingOver: this.isFailingOver,
      lastFailoverTime: last?.timestamp,
    };
  }

  public getStatus(): SignalingStatus {
    const relay = this.getRelayStatus(this.activeTransport);
    return {
      activeTransport: this.activeTransport,
      availableTransports: [...this.availableTransports],
      connectedPeers: Array.from(this.directConnectedPeers),
      latencyMs: relay.connected > 0 ? 25 : 999,
    };
  }

  /**
   * Internal room instantiation delegator for active transport.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected createRoomForTransport(
    transport: SignalingTransport,
    config: any,
    topic: string,
    callbacks?: any,
    preserveMonitoring = false,
  ): any {
    const urls = this.transportUrls(transport);
    const redundancy = urls.length;
    const relayConfig = { ...config.relayConfig, urls, redundancy };
    if (transport === 'mqtt') {
      const nostrUrls = this.hybridNostrUrls();
      const hybridUrls = [...urls, ...nostrUrls];
      const hybridConfig = {
        ...config,
        relayConfig: { ...config.relayConfig, urls: hybridUrls, nostrUrls, redundancy: hybridUrls.length },
      };
      if (!preserveMonitoring) this.startMqttRelayMonitoring();
      return joinHybridRoom(hybridConfig, topic, callbacks);
    } else if (transport === 'nostr') {
      if (!preserveMonitoring) this.stopMqttRelayMonitoring();
      return joinNostrRoom({ ...config, relayConfig }, topic, callbacks);
    } else if (transport === 'torrent') {
      if (!preserveMonitoring) this.stopMqttRelayMonitoring();
      return joinTorrentRoom({ ...config, relayConfig }, topic, callbacks);
    } else {
      if (!preserveMonitoring) this.startMqttRelayMonitoring();
      return joinMqttRoom({ ...config, relayConfig }, topic, callbacks);
    }
  }

  /**
   * Creates a room instance on the active signaling transport.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public joinRoom(config: any, topic: string, callbacks?: any): any {
    if (callbacks?.backgroundProbe && !this.lanRoom) {
      if (!this.activeRoom && !this.isFailingOver) {
        this.roomPreferences = loadRendezvousPreferences();
      }
      const probeRoom = this.createRoomForTransport(this.activeTransport, config, topic, callbacks, true);
      if (probeRoom && typeof probeRoom === 'object') {
        this.isolatedProbeRooms.add(probeRoom);
      }
      return probeRoom;
    }
    const isPreviewWithActiveRoom = Boolean(callbacks?.previewOnly && this.activeRoom && !this.lanRoom);
    if (isPreviewWithActiveRoom) {
      const previewRoom = this.createRoomForTransport(this.activeTransport, config, topic, callbacks, true);
      if (previewRoom && typeof previewRoom === 'object') {
        this.isolatedPreviewRooms.add(previewRoom);
      }
      return previewRoom;
    }
    if (this.lanRoom) {
      this.activeTransport = 'lan';
      this.availableTransports = ['lan'];
    } else if (!this.isFailingOver) {
      this.roomPreferences = loadRendezvousPreferences();
      this.availableTransports = (['mqtt', 'nostr', 'torrent'] as const).filter(
        (transport) => enabledRendezvousUrls(this.roomPreferences, transport).length > 0,
      );
      this.activeTransport = this.availableTransports[0] ?? 'mqtt';
    }
    this.lastRoomParams = { config, topic, callbacks };
    this.roomJoinedTimestamp = Date.now();
    this.consecutiveStalls = 0;

    console.log(`[SignalingManager] Joining room on transport "${this.activeTransport}" (topic: ${topic})`);

    const room = this.lanRoom
      ? this.lanRoom.join(config, topic, callbacks)
      : this.createRoomForTransport(this.activeTransport, config, topic, callbacks);

    if (this.activeRoom && this.activeRoom !== room) {
      const oldRoom = this.activeRoom;
      try {
        Promise.resolve(oldRoom.leave()).catch(() => {});
      } catch {}
    }
    this.activeRoom = room;
    if (!this.lanRoom) this.startWatchdog();
    this.notifyStatusChange();
    return room;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public promotePreviewRoom(room: any, config: any, topic: string, callbacks?: any): void {
    if (!room || this.activeRoom === room || this.lanRoom || !this.isolatedPreviewRooms.has(room)) return;
    this.isolatedPreviewRooms.delete(room);
    if (this.activeRoom && this.activeRoom !== room) {
      const oldRoom = this.activeRoom;
      try {
        Promise.resolve(oldRoom.leave()).catch(() => {});
      } catch {}
    }
    this.activeRoom = room;
    this.lastRoomParams = { config, topic, callbacks };
    this.roomJoinedTimestamp = Date.now();
    this.consecutiveStalls = 0;
    this.startWatchdog();
    this.notifyStatusChange();
  }

  /**
   * Leaves current room and terminates signaling connections.
   * If targetRoom is specified, only tears down if activeRoom matches it, preventing stale async leaves.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public async leaveRoom(targetRoom?: any): Promise<void> {
    if (targetRoom && typeof targetRoom === 'object' && this.isolatedProbeRooms.has(targetRoom)) {
      this.isolatedProbeRooms.delete(targetRoom);
      try {
        await Promise.resolve(targetRoom.leave()).catch(() => {});
      } catch {}
      return;
    }
    if (targetRoom && this.activeRoom && this.activeRoom !== targetRoom) {
      console.log('[SignalingManager] Ignoring stale leaveRoom call for inactive room instance');
      try {
        await Promise.resolve(targetRoom.leave()).catch(() => {});
      } catch {}
      return;
    }

    this.stopWatchdog();
    this.stopMqttRelayMonitoring();
    if (this.activeRoom) {
      try {
        await this.activeRoom.leave();
      } catch (err) {
        console.warn('[SignalingManager] Error leaving active room:', err);
      }
      this.activeRoom = null;
    }
    this.lastRoomParams = null;
    const lanRoom = this.lanRoom;
    this.lanRoom = null;
    await lanRoom?.close();
    this.directConnectedPeers.clear();
    this.consecutiveStalls = 0;
    this.activeTransport = 'mqtt';
    this.roomPreferences = loadRendezvousPreferences();
    this.availableTransports = (['mqtt', 'nostr', 'torrent'] as const).filter(
      (transport) => enabledRendezvousUrls(this.roomPreferences, transport).length > 0,
    );
    this.isFailingOver = false;
    this.notifyStatusChange();
  }

  /**
   * Proactively broadcasts an instant presence announcement on the active signaling transport.
   * If targetPeerId is provided, also dispatches directly to the peer's private topic.
   * Used by in-mesh bridging to force immediate WebRTC handshake between indirect pairs.
   */
  public async reannounce(topic: string, targetPeerId?: string): Promise<void> {
    const appId = this.lastRoomParams?.config?.appId;
    if (this.lanRoom && this.activeRoom && topic === this.lastRoomParams?.topic && typeof appId === 'string') {
      const lanRoom = this.lanRoom;
      const room = this.activeRoom;
      const rootTopic = await computeTrysteroSha1(`Trystero@${appId}@${topic}`);
      if (this.lanRoom !== lanRoom || this.activeRoom !== room) return;
      const payload = JSON.stringify({ peerId: this.getSelfId() });
      await lanRoom.relay.publish(rootTopic, payload).catch(() => {});
      if (targetPeerId) {
        const peerTopic = await computeTrysteroSha1(`Trystero@${appId}@${topic}@${targetPeerId}`);
        if (this.lanRoom !== lanRoom || this.activeRoom !== room) return;
        await lanRoom.relay.publish(peerTopic, payload).catch(() => {});
      }
      return;
    }
    if (
      this.activeTransport !== 'mqtt' ||
      !this.activeRoom ||
      topic !== this.lastRoomParams?.topic ||
      typeof appId !== 'string'
    )
      return;
    const room = this.activeRoom;
    try {
      const rootTopic = await computeTrysteroSha1(`Trystero@${appId}@${topic}`);
      if (this.activeRoom !== room || this.activeTransport !== 'mqtt') return;
      const payload = JSON.stringify({ peerId: this.getSelfId() });

      this.monitoredMqttSockets.forEach((client) => {
        if (client && (client.connected || client.readyState === 1) && typeof client.publish === 'function') {
          try {
            client.publish(rootTopic, payload);
          } catch {}
        }
      });
      void publishOnNostrRelays(this.hybridNostrUrls(), rootTopic, payload).catch(() => {});

      if (targetPeerId) {
        const peerTopic = await computeTrysteroSha1(`Trystero@${appId}@${topic}@${targetPeerId}`);
        if (this.activeRoom !== room || this.activeTransport !== 'mqtt') return;
        this.monitoredMqttSockets.forEach((client) => {
          if (client && (client.connected || client.readyState === 1) && typeof client.publish === 'function') {
            try {
              client.publish(peerTopic, payload);
            } catch {}
          }
        });
        void publishOnNostrRelays(this.hybridNostrUrls(), peerTopic, payload).catch(() => {});
      }
    } catch (err) {
      console.warn('[SignalingManager] Reannounce error:', err);
    }
  }

  /**
   * Advances to next transport in the failover chain:
   * MQTT -> Nostr -> Torrent -> MQTT
   */
  public recordWatchdogFailure(reason = 'relay_connectivity_loss'): SignalingTransport {
    if (this.isFailingOver || this.availableTransports.length < 2) return this.activeTransport;
    const previousTransport = this.activeTransport;
    const currentIdx = this.availableTransports.indexOf(this.activeTransport);
    const nextIdx = (currentIdx + 1) % this.availableTransports.length;
    const nextTransport = this.availableTransports[nextIdx]!;

    const event: SignalingFailoverEvent = {
      from: previousTransport,
      to: nextTransport,
      reason,
      timestamp: Date.now(),
    };

    this.failoverHistory.push({
      from: previousTransport,
      to: nextTransport,
      timestamp: event.timestamp,
    });

    console.warn(
      `[SignalingManager] Signaling failover triggered: ${previousTransport} -> ${nextTransport} (Reason: ${reason})`,
    );

    this.activeTransport = nextTransport;
    this.roomJoinedTimestamp = Date.now();
    this.consecutiveStalls = 0;

    this.failoverListeners.forEach((cb) => {
      try {
        cb(event);
      } catch (err) {
        console.error('[SignalingManager] Error in failover listener:', err);
      }
    });

    this.notifyStatusChange();

    // Trigger automatic reconnection if a room is active
    if (this.activeRoom && this.lastRoomParams && !this.isFailingOver) {
      this.executeRoomFailover(nextTransport, previousTransport);
    }

    return nextTransport;
  }

  private async executeRoomFailover(
    nextTransport: SignalingTransport,
    previousTransport: SignalingTransport,
  ): Promise<void> {
    this.isFailingOver = true;
    try {
      if (this.reconnectHandler) {
        await this.reconnectHandler(nextTransport, previousTransport);
      }
    } catch (err) {
      console.error('[SignalingManager] Error in room reconnection handler during failover:', err);
    } finally {
      this.isFailingOver = false;
      this.notifyStatusChange();
    }
  }

  /**
   * Manually switches signaling transport.
   */
  public async switchTransport(transport: SignalingTransport): Promise<boolean> {
    if (!this.availableTransports.includes(transport) || transport === this.activeTransport) {
      return false;
    }

    const previousTransport = this.activeTransport;
    this.activeTransport = transport;
    this.consecutiveStalls = 0;

    this.failoverHistory.push({
      from: previousTransport,
      to: transport,
      timestamp: Date.now(),
    });

    this.notifyStatusChange();

    if (this.activeRoom && this.lastRoomParams) {
      await this.executeRoomFailover(transport, previousTransport);
    }

    return true;
  }

  public setPeerConnected(peerId: string): void {
    this.directConnectedPeers.add(peerId);
    this.notifyStatusChange();
  }

  public setPeerDisconnected(peerId: string): void {
    this.directConnectedPeers.delete(peerId);
    this.notifyStatusChange();
  }

  public startWatchdog(intervalMs = 1500): void {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      this.checkRelayHealth();
    }, intervalMs);
  }

  public stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Watchdog health check:
   * Inspects active relay sockets. If all relays are closed or unreachable for > 3.0s,
   * triggers transport failover.
   */
  public checkRelayHealth(): void {
    if (!this.activeRoom || this.lanRoom) return;

    // Allow 4.0s grace period after initial room join before diagnosing stall
    const now = Date.now();
    if (now - this.roomJoinedTimestamp < 4000) {
      return;
    }

    const relay = this.getRelayStatus(this.activeTransport);

    // MQTT.js can hide Trystero's internal WebSocket. A connected MQTT probe
    // means the broker is reachable, so let Trystero reconnect instead of
    // moving only this client to another signaling network.
    if (
      this.activeTransport === 'mqtt' &&
      (relay.connected > 0 || [...this.mqttSocketStatuses.values()].some((status) => status.connected))
    ) {
      this.consecutiveStalls = 0;
      return;
    }

    // Wait for slow MQTT TLS/WebSocket handshakes up to the 7s connectTimeout
    // (plus 1s margin) before counting stalls on weak PCs or slow networks.
    if (
      this.activeTransport === 'mqtt' &&
      now - this.roomJoinedTimestamp < 8000 &&
      this.monitoredMqttSockets.size > 0 &&
      [...this.mqttSocketStatuses.values()].some((status) => status.readyState === 0)
    ) {
      return;
    }

    // Keep established media/data channels alive. Peers on different signaling
    // transports cannot discover each other, so defer automatic migration while
    // an existing mesh edge can still relay membership information.
    if (this.directConnectedPeers.size > 0) {
      this.consecutiveStalls = 0;
      return;
    }

    if (relay.connected === 0) {
      this.consecutiveStalls++;
      console.warn(
        `[SignalingManager/Watchdog] 0 relays connected on ${this.activeTransport} (stall count: ${this.consecutiveStalls}/${this.maxConsecutiveStalls})`,
      );

      if (this.consecutiveStalls >= this.maxConsecutiveStalls && !this.isFailingOver) {
        this.recordWatchdogFailure('all_relays_unreachable');
      }
    } else {
      this.consecutiveStalls = 0;
    }
  }

  public onStatusChange(callback: (status: SignalingStatus) => void): () => void {
    this.statusListeners.push(callback);
    return () => {
      const idx = this.statusListeners.indexOf(callback);
      if (idx !== -1) this.statusListeners.splice(idx, 1);
    };
  }

  public onFailover(callback: (event: SignalingFailoverEvent) => void): () => void {
    this.failoverListeners.push(callback);
    return () => {
      const idx = this.failoverListeners.indexOf(callback);
      if (idx !== -1) this.failoverListeners.splice(idx, 1);
    };
  }

  public notifyStatusChange(connectedPeers?: string[], latencyMs?: number): void {
    const status = this.getStatus();
    if (connectedPeers) {
      status.connectedPeers = connectedPeers;
    }
    if (latencyMs !== undefined) {
      status.latencyMs = latencyMs;
    }

    this.statusListeners.forEach((cb) => {
      try {
        cb(status);
      } catch (err) {
        console.error('[SignalingManager] Error in status callback:', err);
      }
    });
  }
}

export const signalingManager = new SignalingManager();
