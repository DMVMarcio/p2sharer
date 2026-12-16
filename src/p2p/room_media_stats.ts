import { selfId } from '@trystero-p2p/core';
import { streamOwner, streamSlotKey } from '../core/media/media_streams.ts';
import { selectedIceRoute, type IceStat } from '../core/network/ice_route.ts';
import {
  codecFromNativeEncoder,
  codecFromRtpStats,
  completeHiddenDecoder,
  sameCodecInfo,
  validCodecInfo,
  type CodecInfo,
} from '../core/media/codec_info.ts';
import type { PeerStatsInfo, RoomSlotInfo } from '../core/types.ts';
import { MediaCoordinator } from './media_coordinator.ts';
import type { NativeSenderStats } from './native_video_transport.ts';

/** Room state the statistics sampler reads; the room manager owns the connections. */
export interface RoomMediaStatsHost {
  /** Trystero peer objects keyed by peer id, or null outside a room. */
  getPeers(): Record<string, unknown> | null;
  getRoomSlots(): RoomSlotInfo[];
  getLocalStream(): MediaStream | null;
  getTargetFps(): number;
  isLocalMedia(mediaId: string): boolean;
  /** True while local media exists and at least one admitted peer could watch it. */
  hasLocalViewers(): boolean;
  getNativeReceiver(owner: string, mediaId: string): RTCPeerConnection | undefined;
  getNativeSenderStats(mediaId: string): Promise<NativeSenderStats[] | undefined>;
  getTrackedPing(peerId: string): number | null;
  setTrackedPing(peerId: string, pingMs: number): void;
  /** Sends `media_encoder_v1` to one peer, or to every admitted peer without a target. */
  sendEncoder(payload: { mediaId: string; encoder: CodecInfo }, target?: string): void;
}

interface CachedStats {
  stats: PeerStatsInfo;
  timestamp: number;
}

const STATS_CACHE_MS = 800;
const ENCODER_SAMPLE_INTERVAL_MS = 5000;
const MEDIA_ID = /^[a-zA-Z0-9_-]{1,100}$/;

/** Resolves the RTCPeerConnection inside a Trystero peer entry. */
function peerConnection(peer: unknown): RTCPeerConnection | undefined {
  const entry = peer as { connection?: RTCPeerConnection; pc?: RTCPeerConnection } | undefined;
  return (entry?.connection || entry?.pc || entry) as RTCPeerConnection | undefined;
}

/**
 * Stream statistics for overlays (bitrate, FPS, resolution, route, ping) and the encoder and
 * decoder identities shared between streamers and viewers.
 */
export class RoomMediaStatsController {
  private lastPeerStats = new Map<string, { bytesReceived: number; timestamp: number }>();
  private lastLocalStats: { bytesSent: number; timestamp: number } | null = null;
  private peerStatsCache = new Map<string, CachedStats>();
  private localStatsCache: CachedStats | null = null;
  private mediaStatsSamples = new Map<
    string,
    { bytes: number; at: number; nativeFrames?: number; framesDecoded: number; processingSeconds: number }
  >();
  /** Encoder per local media id, as last shared with viewers. */
  private localEncoders = new Map<string, CodecInfo>();
  /** Streamers' encoders keyed by stream slot (`owner/mediaId`). */
  private remoteEncoders = new Map<string, CodecInfo>();
  private lastEncoderSampleAt = 0;

  private readonly host: RoomMediaStatsHost;

  constructor(host: RoomMediaStatsHost) {
    this.host = host;
  }

  public peerPing(peerId: string): number | null {
    peerId = streamOwner(peerId);
    if (peerId === 'local' || peerId === selfId) return 0;
    return this.host.getTrackedPing(peerId) ?? this.peerStatsCache.get(peerId)?.stats.pingMs ?? null;
  }

  public async localBroadcasterStats(): Promise<PeerStatsInfo> {
    const now = Date.now();
    if (this.localStatsCache && now - this.localStatsCache.timestamp < STATS_CACHE_MS) {
      return this.localStatsCache.stats;
    }

    let fps: number | null = this.host.getTargetFps() || 60;
    let width: number | null = null;
    let height: number | null = null;
    let bitrateKbps: number | null = this.localStatsCache?.stats.bitrateKbps ?? null;

    const localStream = this.host.getLocalStream();
    const peers = this.host.getPeers();
    if (!localStream || !peers) {
      const emptyResult: PeerStatsInfo = {
        pingMs: 0,
        fps,
        width,
        height,
        bitrateKbps: null,
        connectionType: 'P2P Direto',
      };
      this.localStatsCache = { stats: emptyResult, timestamp: now };
      return emptyResult;
    }

    try {
      const settings = localStream.getVideoTracks()[0]?.getSettings?.();
      if (settings) {
        width = settings.width || null;
        height = settings.height || null;
        if (settings.frameRate) fps = Math.round(settings.frameRate);
      }

      const peerList = Object.values(peers);
      let totalBytesSent = 0;
      let timestamp = Date.now();
      let foundOutbound = false;

      for (const peer of peerList) {
        const pc = peerConnection(peer);
        if (pc && typeof pc.getStats === 'function') {
          const stats = await pc.getStats();
          stats.forEach((report) => {
            if (report.type === 'outbound-rtp' && report.kind === 'video') {
              if (typeof report.bytesSent === 'number') {
                totalBytesSent += report.bytesSent;
                foundOutbound = true;
              }
              if (typeof report.framesPerSecond === 'number' && report.framesPerSecond > 0) {
                fps = Math.round(report.framesPerSecond);
              }
              if (typeof report.timestamp === 'number') timestamp = report.timestamp;
            }
          });
        }
      }

      if (foundOutbound) {
        if (this.lastLocalStats) {
          const deltaBytes = totalBytesSent - this.lastLocalStats.bytesSent;
          const deltaSec = (timestamp - this.lastLocalStats.timestamp) / 1000;
          if (deltaSec >= 0.5 && deltaBytes >= 0) {
            const peerCount = Math.max(1, peerList.length);
            bitrateKbps = Math.round((deltaBytes * 8) / (deltaSec * 1000 * peerCount));
            this.lastLocalStats = { bytesSent: totalBytesSent, timestamp };
          }
        } else {
          this.lastLocalStats = { bytesSent: totalBytesSent, timestamp };
        }
      }
    } catch (err) {
      console.warn('[P2P] Failed to get local broadcaster stats:', err);
    }

    const result: PeerStatsInfo = { pingMs: 0, fps, width, height, bitrateKbps, connectionType: 'P2P Direto' };
    this.localStatsCache = { stats: result, timestamp: Date.now() };
    return result;
  }

  public async peerStats(peerId: string): Promise<PeerStatsInfo | null> {
    const slot = this.host.getRoomSlots().find((slot) => slot.peerId === peerId);
    if (slot?.mediaId) return this.mediaStats(slot);
    peerId = streamOwner(peerId);
    if (peerId === 'local' || peerId === selfId) return this.localBroadcasterStats();
    const cached = this.peerStatsCache.get(peerId);
    if (cached && Date.now() - cached.timestamp < STATS_CACHE_MS) return cached.stats;

    const pingMs = this.peerPing(peerId);
    let fps: number | null = null;
    let width: number | null = null;
    let height: number | null = null;
    let bitrateKbps: number | null = cached?.stats.bitrateKbps ?? null;
    let connectionType = 'Rota desconhecida';

    try {
      const pc = peerConnection(this.host.getPeers()?.[peerId]);
      if (pc && typeof pc.getStats === 'function') {
        const stats = await pc.getStats();
        const routeReports: IceStat[] = [];
        let bytesReceived: number | null = null;
        let timestamp: number = Date.now();

        stats.forEach((report) => {
          routeReports.push(report);
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if (typeof report.framesPerSecond === 'number') fps = Math.round(report.framesPerSecond);
            if (typeof report.frameWidth === 'number' && typeof report.frameHeight === 'number') {
              width = report.frameWidth;
              height = report.frameHeight;
            }
            if (typeof report.bytesReceived === 'number') bytesReceived = report.bytesReceived;
            if (typeof report.timestamp === 'number') timestamp = report.timestamp;
          }
        });
        const route = selectedIceRoute(routeReports);
        connectionType = route.connectionType;

        if (bytesReceived !== null) {
          const last = this.lastPeerStats.get(peerId);
          if (last) {
            const deltaBytes = bytesReceived - last.bytesReceived;
            const deltaSec = (timestamp - last.timestamp) / 1000;
            if (deltaSec >= 0.5 && deltaBytes >= 0) {
              bitrateKbps = Math.round((deltaBytes * 8) / (deltaSec * 1000));
              this.lastPeerStats.set(peerId, { bytesReceived, timestamp });
            }
          } else {
            this.lastPeerStats.set(peerId, { bytesReceived, timestamp });
          }
        }

        const result: PeerStatsInfo = {
          pingMs: route.pingMs ?? pingMs,
          fps,
          width,
          height,
          bitrateKbps,
          connectionType,
        };
        this.peerStatsCache.set(peerId, { stats: result, timestamp: Date.now() });
        return result;
      }
    } catch {}

    const fallbackResult: PeerStatsInfo = { pingMs, fps: null, width: null, height: null, bitrateKbps, connectionType };
    this.peerStatsCache.set(peerId, { stats: fallbackResult, timestamp: Date.now() });
    return fallbackResult;
  }

  /** Accepts a streamer's encoder announcement; the caller has already checked admission. */
  public receiveEncoder(peerId: string, data: { mediaId?: unknown; encoder?: unknown } | null | undefined): void {
    if (!data || typeof data.mediaId !== 'string' || !MEDIA_ID.test(data.mediaId)) return;
    const key = streamSlotKey(peerId, data.mediaId);
    if (validCodecInfo(data.encoder)) this.remoteEncoders.set(key, data.encoder);
    else if (data.encoder === null) this.remoteEncoders.delete(key);
  }

  /** Replays known local encoders to a peer that just received the media manifest. */
  public replayEncoders(target: string): void {
    for (const [mediaId, encoder] of this.localEncoders) this.host.sendEncoder({ mediaId, encoder }, target);
  }

  /** Samples local encoders while streaming, even when no local card polls statistics. */
  public sampleLocalEncoders(now: number): void {
    if (now - this.lastEncoderSampleAt < ENCODER_SAMPLE_INTERVAL_MS) return;
    this.lastEncoderSampleAt = now;
    for (const mediaId of this.localEncoders.keys())
      if (!this.host.isLocalMedia(mediaId)) this.localEncoders.delete(mediaId);
    if (!this.host.hasLocalViewers()) return;
    for (const slot of this.host.getRoomSlots())
      if (slot.isLocal && slot.mediaId && slot.isStreaming) void this.mediaStats(slot).catch(() => {});
  }

  /** Drops a departed peer's samples, including those of its per-media stream slots. */
  public removePeer(peerId: string): void {
    for (const map of [this.remoteEncoders, this.peerStatsCache, this.mediaStatsSamples])
      for (const key of map.keys()) if (streamOwner(key) === peerId) map.delete(key);
    this.lastPeerStats.delete(peerId);
  }

  public clear(): void {
    this.lastPeerStats.clear();
    this.lastLocalStats = null;
    this.peerStatsCache.clear();
    this.localStatsCache = null;
    this.mediaStatsSamples.clear();
    this.localEncoders.clear();
    this.remoteEncoders.clear();
    this.lastEncoderSampleAt = 0;
  }

  /** Tells viewers which encoder produces a local stream when it first appears or changes. */
  private shareLocalEncoder(mediaId: string, encoder: CodecInfo | null): void {
    if (!encoder || sameCodecInfo(this.localEncoders.get(mediaId), encoder)) return;
    this.localEncoders.set(mediaId, encoder);
    this.host.sendEncoder({ mediaId, encoder });
  }

  private async mediaStats(slot: RoomSlotInfo): Promise<PeerStatsInfo> {
    const key = slot.peerId;
    const cached = this.peerStatsCache.get(key);
    if (cached && Date.now() - cached.timestamp < STATS_CACHE_MS) return cached.stats;
    const track = slot.stream?.getVideoTracks()[0];
    const settings = track?.getSettings?.();
    const result: PeerStatsInfo = {
      pingMs: slot.isLocal ? 0 : this.peerPing(slot.ownerPeerId || key),
      fps: settings?.frameRate ? Math.round(settings.frameRate) : null,
      width: settings?.width || null,
      height: settings?.height || null,
      bitrateKbps: cached?.stats.bitrateKbps ?? null,
      connectionType: 'P2P Direto',
    };
    let bytes = 0;
    let timestamp = 0;
    let connections = 0;
    let nativeFrames: number | undefined;
    let framesDecoded = 0;
    let processingSeconds = 0;
    let browserCodec: CodecInfo | null = null;
    try {
      for (const [owner, peer] of Object.entries(this.host.getPeers() ?? {})) {
        if (!slot.isLocal && owner !== slot.ownerPeerId) continue;
        const pc =
          (!slot.isLocal && slot.mediaId ? this.host.getNativeReceiver(owner, slot.mediaId) : undefined) ||
          peerConnection(peer);
        const endpoint = slot.isLocal
          ? pc?.getSenders?.().find((sender) => sender.track === track)
          : pc?.getReceivers?.().find((receiver) => receiver.track === track);
        if (!pc || !endpoint?.getStats) continue;
        const reports = await endpoint.getStats();
        if (slot.isLocal) MediaCoordinator.logSenderEncoder(endpoint as RTCRtpSender, reports, slot.mediaId);
        browserCodec ??= codecFromRtpStats(reports, slot.isLocal ? 'encoder' : 'decoder');
        reports.forEach((report) => {
          if (report.type !== (slot.isLocal ? 'outbound-rtp' : 'inbound-rtp') || report.kind !== 'video') return;
          if (typeof report.framesPerSecond === 'number') result.fps = Math.round(report.framesPerSecond);
          if (report.frameWidth) result.width = report.frameWidth;
          if (report.frameHeight) result.height = report.frameHeight;
          bytes += (slot.isLocal ? report.bytesSent : report.bytesReceived) || 0;
          framesDecoded += report.framesDecoded || 0;
          processingSeconds += report.totalProcessingDelay || 0;
          timestamp = Math.max(timestamp, report.timestamp || 0);
        });
        connections++;
        if (!slot.isLocal) {
          const routeReports: IceStat[] = [];
          (await pc.getStats()).forEach((report) => routeReports.push(report));
          const route = selectedIceRoute(routeReports);
          result.connectionType = route.connectionType;
          if (route.pingMs !== null) {
            result.pingMs = route.pingMs;
            this.host.setTrackedPing(slot.ownerPeerId || key, route.pingMs);
          }
        }
      }
      if (slot.isLocal && slot.mediaId) {
        const native = await this.host.getNativeSenderStats(slot.mediaId);
        // Native routes carry the capture's own hardware encoder output; prefer it when present.
        const nativeEncoder = native?.map((sender) => codecFromNativeEncoder(sender.encoder)).find(Boolean) ?? null;
        result.encoder = nativeEncoder ?? browserCodec;
        this.shareLocalEncoder(slot.mediaId, result.encoder);
        if (native?.length) {
          bytes += native.reduce((total, sender) => total + sender.bytes, 0);
          nativeFrames = native.reduce((total, sender) => total + sender.frames, 0);
          timestamp = Date.now();
          connections += native.length;
        }
      }
      const previous = this.mediaStatsSamples.get(key);
      if (timestamp && previous && timestamp - previous.at >= 500 && bytes >= previous.bytes) {
        result.bitrateKbps = Math.round(
          ((bytes - previous.bytes) * 8) / (timestamp - previous.at) / Math.max(1, connections),
        );
        const frames = framesDecoded - previous.framesDecoded;
        const processing = processingSeconds - previous.processingSeconds;
        if (frames > 0 && processing > 0) result.videoDelayMs = Math.round((processing * 1000) / frames);
        if (
          nativeFrames !== undefined &&
          previous.nativeFrames !== undefined &&
          nativeFrames >= previous.nativeFrames
        ) {
          result.fps = Math.round(
            ((nativeFrames - previous.nativeFrames) * 1000) / (timestamp - previous.at) / Math.max(1, connections),
          );
        }
      }
      if (timestamp && (!previous || timestamp - previous.at >= 500))
        this.mediaStatsSamples.set(key, { bytes, at: timestamp, nativeFrames, framesDecoded, processingSeconds });
      if (!slot.isLocal) {
        result.decoder = await completeHiddenDecoder(browserCodec);
        result.encoder = this.remoteEncoders.get(key) ?? null;
      }
    } catch (error) {
      console.warn('[Media] Could not sample transmission stats:', error);
    }
    this.peerStatsCache.set(key, { stats: result, timestamp: Date.now() });
    return result;
  }
}
