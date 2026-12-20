import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { validStreamDescriptors, type StreamDescriptor } from '../core/media/media_streams.ts';
import { nativeSenderSource, type NativeSenderSource } from '../video/native_sender_source.ts';
import { MediaCoordinator } from './media_coordinator.ts';
import { logDiagnostic } from '../core/logger.ts';
import { buildNativeIceServers, summarizeIceDescription, summarizeIceStats } from './ice_config.ts';
import { isIceRouteRelay, type IceStat } from '../core/network/ice_route.ts';
import { isTunneledIceCandidate } from '../core/network/ice_address_diagnostics.ts';

const SETUP_TIMEOUT_MS = 10_000;
const FIRST_VIDEO_TIMEOUT_MS = 6_000;
/** A lost `ready` would make the sender drop a working route, so it repeats within the sender's deadline. */
const READY_REPEAT_MS = 1_200;
const READY_REPEATS = 3;
const RELAY_CANDIDATE_HEADSTART_MS = 750;
/**
 * Delays before retrying a native route that failed for a network reason. Browser video keeps
 * playing meanwhile; a later attempt can find the direct path the first one missed.
 */
const NATIVE_RETRY_DELAYS_MS = [8_000, 30_000, 90_000];
/**
 * A route that delivered video this long proved the path works; when it later drops, retries
 * start over instead of spending the budget left by its own negotiation.
 */
const ESTABLISHED_ROUTE_MS = 60_000;
/**
 * A first native route not decoding by then publishes browser video meanwhile, so viewers
 * do not wait on a black stream; a quick native route never pays for the browser encoder.
 */
const BROWSER_BRIDGE_DELAY_MS = 2_500;
/** Receiver rejections caused by the route, not by the peer or its decoder; worth retrying. */
const TRANSIENT_ROUTE_REJECTIONS = new Set([
  'native_relay_when_main_direct',
  'connection_failed',
  'receiver_setup_timeout',
]);

function isRelayIceCandidate(candidate?: RTCIceCandidateInit): boolean {
  return typeof candidate?.candidate === 'string' && /\btyp\s+relay\b/i.test(candidate.candidate);
}

type Signal = {
  id: string;
  kind: 'offer' | 'answer' | 'ice' | 'reject' | 'stop' | 'ready';
  mediaId: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit;
  descriptor?: StreamDescriptor;
  reason?: string;
};
interface Outgoing {
  id: string;
  peer: string;
  descriptor: StreamDescriptor;
  source: NativeSenderSource;
  track: MediaStreamTrack;
  started: number;
  relayOnly?: boolean;
  delayedRelayTimers: Array<ReturnType<typeof setTimeout>>;
  offer?: Signal;
  retryTimer?: ReturnType<typeof setTimeout>;
  answering?: boolean;
  /** The receiver reported decoded video, possibly before the answer was registered. */
  decoded?: boolean;
  ready?: boolean;
  readyAt?: number;
  timer: ReturnType<typeof setTimeout>;
  offered: boolean;
  answered: boolean;
  candidates: RTCIceCandidateInit[];
  localCandidates: RTCIceCandidateInit[];
  /** 0 for the first route; retries run while browser video is already published. */
  attempt: number;
  bridgeTimer?: ReturnType<typeof setTimeout>;
  /** Browser video was published while this route negotiated. */
  bridged?: boolean;
}
interface Incoming {
  id: string;
  peer: string;
  descriptor: StreamDescriptor;
  pc?: RTCPeerConnection;
  relayOnly?: boolean;
  delayedRelayTimers: Array<ReturnType<typeof setTimeout>>;
  /** Startup checks first, then the repeated `ready`. */
  timer: ReturnType<typeof setInterval>;
  remoteReady: boolean;
  candidates: RTCIceCandidateInit[];
  started: number;
  connectedAt?: number;
  verifiedFrames?: boolean;
  rcDatagram?: RTCDataChannel;
  rcInput?: RTCDataChannel;
  stream?: MediaStream;
  probe?: HTMLVideoElement;
  iceSummary?: ReturnType<typeof summarizeIceStats>;
  sampledAt?: number;
  videoStats?: { bytesReceived: number; framesReceived: number; framesDecoded: number; keyFramesDecoded: number };
}
interface TransportConfig {
  rtc: (peerId?: string) => RTCConfiguration | Promise<RTCConfiguration>;
  send: (peer: string, signal: Signal) => void;
  permitted: (peer: string, descriptor?: StreamDescriptor) => boolean;
  receive: (peer: string, stream: MediaStream, descriptor: StreamDescriptor) => void;
  fallback: (peer: string, mediaId: string) => void;
  ready?: (peer: string, mediaId: string) => void;
  /** Publishes browser video while the first native route is still negotiating. */
  bridge?: (peer: string, mediaId: string) => void;
  isMainRouteDirect?: (peer: string) => Promise<boolean> | boolean;
  /** Current local transmission for a retry, or undefined once it stopped. */
  media?: (mediaId: string) => { stream: MediaStream; descriptor: StreamDescriptor } | undefined;
}
export interface NativeSenderStats {
  frames: number;
  bytes: number;
  keyframes: number;
  gaps: number;
  encoderBitrate: number;
  budget: number;
  cap: number;
  state: string;
  routeCount: number;
  /** `{ kind, codec }` of the capture's hardware encoder; see `codecFromNativeEncoder`. */
  encoder?: unknown;
}

/** Separate standard RTP connection for native encoded video; room signaling and audio remain canonical. */
export class NativeVideoTransport {
  private outgoing = new Map<string, Outgoing>();
  private incoming = new Map<string, Incoming>();
  private blocked = new Set<string>();
  private retries = new Map<string, ReturnType<typeof setTimeout>>();
  private unlisten: UnlistenFn | undefined;
  private listening: Promise<void> | undefined;
  private closed = false;
  private config: TransportConfig;
  constructor(config: TransportConfig) {
    this.config = config;
  }
  private key(peer: string, mediaId: string): string {
    return `${peer}/${mediaId}`;
  }
  private ensureListener(): Promise<void> {
    return (this.listening ??= listen<{ id: string; kind: string; candidate?: RTCIceCandidateInit; reason?: string }>(
      'native-video-signal',
      ({ payload }) => {
        const route = [...this.outgoing.values()].find((r) => r.id === payload.id);
        if (!route || this.closed) return;
        if (payload.kind === 'failed') {
          this.fail(route, 'native_sender_failure', payload.reason);
          return;
        }
        if (payload.kind === 'connected') {
          if (!route.ready) {
            clearTimeout(route.timer);
            route.timer = setTimeout(() => this.fail(route, 'first_video_timeout'), FIRST_VIDEO_TIMEOUT_MS);
          }
          return;
        }
        if (payload.kind === 'ice' && payload.candidate) {
          if (!route.relayOnly && isRelayIceCandidate(payload.candidate)) {
            const candidate = payload.candidate;
            const delayTimer = setTimeout(() => {
              if (!this.current(route)) return;
              if (route.localCandidates.length < 64) route.localCandidates.push(candidate);
              if (route.offered)
                this.send(route.peer, { id: route.id, mediaId: route.descriptor.id, kind: 'ice', candidate });
            }, RELAY_CANDIDATE_HEADSTART_MS);
            route.delayedRelayTimers.push(delayTimer);
            return;
          }
          if (route.localCandidates.length < 64) route.localCandidates.push(payload.candidate);
          if (route.offered)
            this.send(route.peer, {
              id: route.id,
              mediaId: route.descriptor.id,
              kind: 'ice',
              candidate: payload.candidate,
            });
        }
      },
    )
      .then((unlisten) => {
        if (this.closed) unlisten();
        else this.unlisten = unlisten;
      })
      .catch((err) => {
        this.listening = undefined;
        throw err;
      }));
  }
  public dispatch(peer: string, stream: MediaStream, descriptor: StreamDescriptor, forceRestart = false): boolean {
    const track = stream.getVideoTracks()[0];
    const source = nativeSenderSource(track);
    const key = this.key(peer, descriptor.id);
    if (this.closed || !source || this.blocked.has(key) || !this.config.permitted(peer)) return false;
    const existing = this.outgoing.get(key);
    if (existing?.track === track && !forceRestart) return true;
    if (existing) this.closeOutgoing(existing, true);
    this.cancelRetry(key);
    this.startRoute(peer, descriptor, source, track, 0);
    return true;
  }
  private startRoute(
    peer: string,
    descriptor: StreamDescriptor,
    source: NativeSenderSource,
    track: MediaStreamTrack,
    attempt: number,
  ): void {
    const key = this.key(peer, descriptor.id);
    const route: Outgoing = {
      id: crypto.randomUUID(),
      peer,
      descriptor,
      source,
      track,
      offered: false,
      answered: false,
      started: performance.now(),
      delayedRelayTimers: [],
      candidates: [],
      localCandidates: [],
      attempt,
      timer: setTimeout(() => this.fail(route, 'setup_timeout'), SETUP_TIMEOUT_MS),
    };
    this.outgoing.set(key, route);
    if (attempt === 0 && this.config.bridge)
      route.bridgeTimer = setTimeout(() => {
        if (!this.current(route) || route.ready || !this.config.permitted(peer)) return;
        route.bridged = true;
        logDiagnostic(
          'INFO',
          'transmission.native',
          'Native video still negotiating; publishing browser video meanwhile',
          {
            routeId: route.id,
            mediaId: route.descriptor.id,
            elapsedMs: Math.round(performance.now() - route.started),
          },
        );
        this.config.bridge?.(peer, route.descriptor.id);
      }, BROWSER_BRIDGE_DELAY_MS);
    void this.open(route).catch((error) => {
      if (this.outgoing.get(key) !== route) return;
      this.fail(route, 'create_offer_failed', error);
    });
  }
  private async open(route: Outgoing): Promise<void> {
    await this.ensureListener();
    if (!this.current(route)) return;
    const rtc = await this.config.rtc(route.peer);
    if (!this.current(route)) return;
    route.relayOnly = rtc.iceTransportPolicy === 'relay';
    const preferDirect =
      !route.relayOnly &&
      (await Promise.resolve(this.config.isMainRouteDirect?.(route.peer)).catch(() => false)) === true;
    if (!this.current(route)) return;
    const nativeIceServers = buildNativeIceServers(rtc.iceServers);
    logDiagnostic('INFO', 'transmission.native.ice', 'Creating native sender offer', {
      routeId: route.id,
      mediaId: route.descriptor.id,
      relayOnly: rtc.iceTransportPolicy === 'relay',
      preferDirect,
      attempt: route.attempt,
      serverCount: nativeIceServers.length,
      elapsedMs: Math.round(performance.now() - route.started),
    });
    const sdp = await invoke<string>('create_native_video_offer', {
      id: route.id,
      ...route.source,
      peerId: route.peer,
      streamId: route.descriptor.id,
      trackId: route.track.id,
      bitrate: Math.round(route.descriptor.bitrate * 1000),
      iceServers: nativeIceServers,
      relayOnly: rtc.iceTransportPolicy === 'relay',
      preferDirect,
    });
    if (!this.current(route)) {
      await this.closeNative(route);
      return;
    }
    route.offer = { id: route.id, mediaId: route.descriptor.id, kind: 'offer', descriptor: route.descriptor, sdp };
    logDiagnostic('INFO', 'transmission.native.ice', 'Native sender offer created', {
      routeId: route.id,
      elapsedMs: Math.round(performance.now() - route.started),
      description: summarizeIceDescription({ type: 'offer', sdp } as RTCSessionDescription),
    });
    this.sendOffer(route);
  }
  private sendOffer(route: Outgoing): void {
    if (!this.current(route) || route.answered || !route.offer) return;
    this.send(route.peer, route.offer);
    route.offered = true;
    for (const candidate of route.localCandidates)
      this.send(route.peer, { id: route.id, mediaId: route.descriptor.id, kind: 'ice', candidate });
    // Admission/manifest handlers can still be binding on reentry. Retry the
    // same route and ICE history until acknowledged, within the setup deadline.
    clearTimeout(route.retryTimer);
    route.retryTimer = setTimeout(() => this.sendOffer(route), 1500);
  }
  private current(route: Outgoing): boolean {
    return !this.closed && this.outgoing.get(this.key(route.peer, route.descriptor.id)) === route;
  }
  private send(peer: string, signal: Signal): void {
    if (!this.closed && this.config.permitted(peer)) this.config.send(peer, signal);
  }
  public async signal(peer: string, value: unknown): Promise<void> {
    if (this.closed || !this.config.permitted(peer) || !validNativeSignal(value)) return;
    const signal = value;
    const key = this.key(peer, signal.mediaId);
    const outgoing = this.outgoing.get(key);
    if (outgoing?.id === signal.id) {
      try {
        if (signal.kind === 'ready') {
          outgoing.decoded = true;
          this.confirm(outgoing);
          return;
        }
        if (signal.kind === 'reject') {
          this.fail(outgoing, 'receiver_rejected', signal.reason);
          return;
        }
        if (signal.kind === 'answer' && !outgoing.answered && !outgoing.answering) {
          outgoing.answering = true;
          await invoke('answer_native_video', {
            id: outgoing.id,
            feedbackToken: outgoing.source.feedbackToken,
            sdp: signal.sdp,
          });
          if (!this.current(outgoing)) return;
          outgoing.answered = true;
          clearTimeout(outgoing.retryTimer);
          logDiagnostic('INFO', 'transmission.native', 'Native H264 offer answered; awaiting transport frames', {
            routeId: outgoing.id,
            mediaId: outgoing.descriptor.id,
            sessionId: outgoing.source.sessionId,
            elapsedMs: Math.round(performance.now() - outgoing.started),
          });
          for (const candidate of outgoing.candidates.splice(0)) await this.nativeIce(outgoing, candidate);
          // Keep the setup deadline until the receiver proves that video decodes, which it may
          // already have done while the answer was still being registered.
          this.confirm(outgoing);
        } else if (signal.kind === 'ice' && signal.candidate) {
          if (outgoing.answered) await this.nativeIce(outgoing, signal.candidate);
          else if (outgoing.candidates.length < 64) outgoing.candidates.push(signal.candidate);
        }
      } catch (error) {
        if (this.current(outgoing)) this.fail(outgoing, 'answer_or_ice_failed', error);
      }
      return;
    }
    if (signal.kind === 'offer') {
      if (!signal.descriptor || !this.config.permitted(peer, signal.descriptor) || this.incoming.size >= 128) return;
      if (this.blocked.has(key)) {
        this.send(peer, { id: signal.id, mediaId: signal.mediaId, kind: 'reject', reason: 'already_blocked' });
        return;
      }
      const old = this.incoming.get(key);
      if (old?.id === signal.id) {
        const answer = old.pc?.localDescription;
        if (answer?.type === 'answer')
          this.send(peer, { id: old.id, mediaId: signal.mediaId, kind: 'answer', sdp: answer.sdp });
        if (old.verifiedFrames) this.send(peer, { id: old.id, mediaId: signal.mediaId, kind: 'ready' });
        return;
      }
      if (old) this.closeIncoming(old);
      const incoming: Incoming = {
        id: signal.id,
        peer,
        descriptor: signal.descriptor,
        candidates: [],
        delayedRelayTimers: [],
        remoteReady: false,
        started: performance.now(),
        timer: setInterval(() => {
          void this.checkReceiver(incoming);
        }, 500),
      };
      this.incoming.set(key, incoming);
      try {
        const rtc = await this.config.rtc(peer);
        if (this.closed || this.incoming.get(key) !== incoming || !this.config.permitted(peer, signal.descriptor))
          return;
        incoming.relayOnly = rtc.iceTransportPolicy === 'relay';
        const pc = new RTCPeerConnection({ ...rtc, bundlePolicy: 'max-bundle' });
        incoming.pc = pc;
        pc.onconnectionstatechange = () => {
          logDiagnostic('INFO', 'transmission.native', 'Native receiver connection state changed', {
            routeId: incoming.id,
            mediaId: incoming.descriptor.id,
            connectionState: pc.connectionState,
            iceState: pc.iceConnectionState,
            elapsedMs: Math.round(performance.now() - incoming.started),
          });
          if (pc.connectionState === 'connected') incoming.connectedAt ??= performance.now();
          if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed')
            this.reject(incoming, 'connection_failed');
        };
        pc.oniceconnectionstatechange = () => {
          if (pc.iceConnectionState === 'failed') this.reject(incoming, 'connection_failed');
        };
        pc.onicecandidate = ({ candidate }) => {
          if (!candidate || this.incoming.get(key) !== incoming) return;
          // A Teredo or 6to4 host candidate would outrank the direct route and tunnel the video.
          if (isTunneledIceCandidate(candidate.candidate)) return;
          const init = candidate.toJSON();
          if (!incoming.relayOnly && isRelayIceCandidate(init)) {
            const delayTimer = setTimeout(() => {
              if (this.incoming.get(key) === incoming) {
                this.send(peer, { id: signal.id, mediaId: signal.mediaId, kind: 'ice', candidate: init });
              }
            }, RELAY_CANDIDATE_HEADSTART_MS);
            incoming.delayedRelayTimers.push(delayTimer);
            return;
          }
          this.send(peer, { id: signal.id, mediaId: signal.mediaId, kind: 'ice', candidate: init });
        };
        pc.ondatachannel = ({ channel }) => {
          if (this.incoming.get(key) !== incoming) return;
          channel.binaryType = 'arraybuffer';
          if (channel.label === 'p2_rc_datagram') incoming.rcDatagram = channel;
          else if (channel.label === 'p2_rc_input') incoming.rcInput = channel;
        };
        pc.ontrack = ({ track }) => {
          if (this.incoming.get(key) !== incoming || !this.config.permitted(peer, incoming.descriptor)) return;
          MediaCoordinator.tuneReceiverJitterBuffer(pc, this.lowLatencyPeers.has(peer));
          if (track.kind !== 'video') return;
          incoming.stream = new MediaStream([track]);
          // A muted probe consumes native video without replacing the currently
          // playing browser route. Handoff requires real decoded frames.
          const probe = document.createElement('video');
          probe.muted = true;
          probe.autoplay = true;
          probe.playsInline = true;
          if (probe.style) {
            probe.style.position = 'fixed';
            probe.style.left = '-9999px';
            probe.style.top = '-9999px';
            probe.style.width = '1px';
            probe.style.height = '1px';
            probe.style.opacity = '0';
            probe.style.pointerEvents = 'none';
          }
          probe.setAttribute?.('aria-hidden', 'true');
          probe.srcObject = incoming.stream;
          if (typeof document !== 'undefined' && document.body?.appendChild) {
            document.body.appendChild(probe);
          }
          incoming.probe = probe;
          void probe.play().catch((error) => {
            if (this.incoming.get(key) === incoming) this.reject(incoming, 'receiver_play_failed', error);
          });
        };
        await pc.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
        if (this.incoming.get(key) !== incoming) return;
        incoming.remoteReady = true;
        for (const candidate of incoming.candidates.splice(0)) await pc.addIceCandidate(candidate);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        logDiagnostic('INFO', 'transmission.native.ice', 'Native receiver answer created', {
          routeId: incoming.id,
          mediaId: signal.mediaId,
          elapsedMs: Math.round(performance.now() - incoming.started),
          remote: summarizeIceDescription(pc.remoteDescription),
          local: summarizeIceDescription(pc.localDescription),
        });
        if (this.incoming.get(key) === incoming)
          this.send(peer, { id: incoming.id, mediaId: signal.mediaId, kind: 'answer', sdp: answer.sdp });
      } catch (error) {
        this.reject(incoming, 'receiver_setup_failed', error);
      }
      return;
    }
    const incoming = this.incoming.get(key);
    if (!incoming || incoming.id !== signal.id) return;
    if (signal.kind === 'stop') {
      this.closeIncoming(incoming);
      return;
    }
    if (signal.kind === 'ice' && signal.candidate) {
      if (isTunneledIceCandidate(signal.candidate.candidate)) return;
      try {
        if (incoming.remoteReady && incoming.pc) await incoming.pc.addIceCandidate(signal.candidate);
        else if (incoming.candidates.length < 64) incoming.candidates.push(signal.candidate);
      } catch (error) {
        this.reject(incoming, 'receiver_ice_failed', error);
      }
    }
  }
  /** Hands video over once the receiver decodes it and the answer that got it there is registered. */
  private confirm(outgoing: Outgoing): void {
    if (!outgoing.decoded || !outgoing.answered || outgoing.ready) return;
    outgoing.ready = true;
    outgoing.readyAt = performance.now();
    clearTimeout(outgoing.timer);
    clearTimeout(outgoing.bridgeTimer);
    // A retry ran beside the browser fallback; native video takes over again.
    if (outgoing.attempt > 0) this.blocked.delete(this.key(outgoing.peer, outgoing.descriptor.id));
    logDiagnostic('INFO', 'transmission.native', 'Receiver confirmed decoded native video; retiring browser video', {
      routeId: outgoing.id,
      mediaId: outgoing.descriptor.id,
      attempt: outgoing.attempt,
      bridged: outgoing.bridged === true,
      elapsedMs: Math.round(performance.now() - outgoing.started),
    });
    this.config.ready?.(outgoing.peer, outgoing.descriptor.id);
  }
  private async checkReceiver(r: Incoming): Promise<void> {
    if (this.incoming.get(this.key(r.peer, r.descriptor.id)) !== r) return;
    if (r.verifiedFrames) return;
    if (!this.config.permitted(r.peer, r.descriptor)) {
      this.closeIncoming(r);
      return;
    }
    const elapsed = performance.now() - r.started;
    if (!r.pc) {
      if (elapsed >= SETUP_TIMEOUT_MS) this.reject(r, 'receiver_setup_timeout');
      return;
    }
    if (r.pc.connectionState === 'failed' || r.pc.iceConnectionState === 'failed') {
      this.reject(r, 'connection_failed');
      return;
    }
    if (r.pc.connectionState === 'connected') r.connectedAt ??= performance.now();
    const stats = await r.pc.getStats().catch(() => undefined);
    if (this.incoming.get(this.key(r.peer, r.descriptor.id)) !== r || r.verifiedFrames) return;
    if (stats) {
      r.iceSummary = summarizeIceStats(stats);
      r.sampledAt = performance.now();
    }
    if (
      !r.relayOnly &&
      r.pc.connectionState === 'connected' &&
      stats &&
      this.config.isMainRouteDirect &&
      isIceRouteRelay(stats.values() as Iterable<IceStat>) === true
    ) {
      const mainDirect = await Promise.resolve(this.config.isMainRouteDirect(r.peer)).catch(() => false);
      if (this.incoming.get(this.key(r.peer, r.descriptor.id)) !== r || r.verifiedFrames) return;
      if (mainDirect) {
        this.reject(r, 'native_relay_when_main_direct');
        return;
      }
    }
    const video = stats && [...stats.values()].find((s) => s.type === 'inbound-rtp' && s.kind === 'video');
    if (video)
      r.videoStats = {
        bytesReceived: video.bytesReceived ?? 0,
        framesReceived: video.framesReceived ?? 0,
        framesDecoded: video.framesDecoded ?? 0,
        keyFramesDecoded: video.keyFramesDecoded ?? 0,
      };
    const received = video?.framesDecoded > 0;
    if (received) {
      r.verifiedFrames = true;
      logDiagnostic('INFO', 'transmission.native', 'Native H264 receiver has video frames', {
        routeId: r.id,
        mediaId: r.descriptor.id,
        elapsedMs: Math.round(elapsed),
      });
      clearInterval(r.timer);
      if (r.stream) this.config.receive(r.peer, r.stream, r.descriptor);
      this.releaseProbe(r);
      const announce = (repeats: number) => {
        this.send(r.peer, { id: r.id, mediaId: r.descriptor.id, kind: 'ready' });
        if (repeats > 0) r.timer = setTimeout(() => announce(repeats - 1), READY_REPEAT_MS);
      };
      announce(READY_REPEATS);
      return;
    }
    if (r.connectedAt !== undefined && performance.now() - r.connectedAt >= FIRST_VIDEO_TIMEOUT_MS) {
      if (typeof document !== 'undefined' && document.hidden && (video?.framesReceived ?? 0) > 0) {
        r.connectedAt = performance.now();
        return;
      }
      this.reject(r, 'no_video_before_receiver_deadline');
    } else if (r.connectedAt === undefined && elapsed >= SETUP_TIMEOUT_MS) {
      this.reject(r, 'receiver_setup_timeout');
    }
  }
  private reject(r: Incoming, reason = 'receiver_failed', error?: unknown): void {
    if (this.incoming.get(this.key(r.peer, r.descriptor.id)) !== r) return;
    // The sender may retry a route failure with a new offer; other failures stay blocked.
    if (!TRANSIENT_ROUTE_REJECTIONS.has(reason)) this.blocked.add(this.key(r.peer, r.descriptor.id));
    logDiagnostic('WARN', 'transmission.native', 'Rejecting native video; requesting browser WebRTC fallback', {
      routeId: r.id,
      mediaId: r.descriptor.id,
      reason,
      error,
      connectionState: r.pc?.connectionState,
      iceState: r.pc?.iceConnectionState,
      videoStats: r.videoStats,
      elapsedMs: Math.round(performance.now() - r.started),
    });
    this.send(r.peer, { id: r.id, mediaId: r.descriptor.id, kind: 'reject', reason });
    this.closeIncoming(r);
  }
  private nativeIce(r: Outgoing, candidate: RTCIceCandidateInit): Promise<void> {
    return invoke('add_native_video_ice', { id: r.id, feedbackToken: r.source.feedbackToken, candidate });
  }
  private closeNative(r: Outgoing): Promise<void> {
    return invoke<void>('close_native_video', { id: r.id, feedbackToken: r.source.feedbackToken }).catch(() => {});
  }
  private fail(r: Outgoing, reason = 'native_route_failed', error?: unknown): void {
    if (!this.current(r)) return;
    const key = this.key(r.peer, r.descriptor.id);
    // Once a route delivered video, the room retired browser video for this viewer, so a later
    // drop leaves nothing playing; it must publish browser video again and is worth retrying.
    const delivered = r.ready === true;
    const established = delivered && r.readyAt !== undefined && performance.now() - r.readyAt >= ESTABLISHED_ROUTE_MS;
    const retryAttempt = established ? 0 : r.attempt;
    const retryDelay =
      delivered || isTransientRouteFailure(r, reason, error) ? NATIVE_RETRY_DELAYS_MS[retryAttempt] : undefined;
    logDiagnostic('WARN', 'transmission.native', 'Native sender failed; fallback=browser WebRTC', {
      routeId: r.id,
      mediaId: r.descriptor.id,
      sessionId: r.source.sessionId,
      reason,
      error,
      offered: r.offered,
      answered: r.answered,
      attempt: r.attempt,
      delivered,
      retryInMs: retryDelay ?? null,
      elapsedMs: Math.round(performance.now() - r.started),
    });
    this.blocked.add(key);
    this.closeOutgoing(r, true);
    // Retries and bridged routes that never delivered still have browser video playing.
    const browserPlaying = !delivered && (r.attempt > 0 || r.bridged === true);
    if (!browserPlaying && this.config.permitted(r.peer)) this.config.fallback(r.peer, r.descriptor.id);
    // retry() starts the next route at attempt + 1.
    r.attempt = retryAttempt;
    if (retryDelay === undefined) return;
    this.cancelRetry(key);
    this.retries.set(
      key,
      setTimeout(() => {
        this.retries.delete(key);
        this.retry(r, key);
      }, retryDelay),
    );
  }
  private retry(previous: Outgoing, key: string): void {
    const media = this.config.media?.(previous.descriptor.id);
    const track = media?.stream.getVideoTracks()[0];
    // A restart, stop or peer change since the failure clears the block or replaces the track.
    if (
      this.closed ||
      !media ||
      track !== previous.track ||
      track.readyState !== 'live' ||
      !this.blocked.has(key) ||
      this.outgoing.has(key) ||
      !this.config.permitted(previous.peer)
    )
      return;
    const source = nativeSenderSource(track);
    if (!source) return;
    this.startRoute(previous.peer, media.descriptor, source, track, previous.attempt + 1);
  }
  private cancelRetry(key: string): void {
    clearTimeout(this.retries.get(key));
    this.retries.delete(key);
  }
  private closeOutgoing(r: Outgoing, notify: boolean): void {
    this.outgoing.delete(this.key(r.peer, r.descriptor.id));
    clearTimeout(r.timer);
    clearTimeout(r.retryTimer);
    clearTimeout(r.bridgeTimer);
    r.delayedRelayTimers?.forEach(clearTimeout);
    if (r.delayedRelayTimers) r.delayedRelayTimers.length = 0;
    if (notify && r.offered) this.send(r.peer, { id: r.id, mediaId: r.descriptor.id, kind: 'stop' });
    void this.closeNative(r);
  }
  private closeIncoming(r: Incoming): void {
    r.delayedRelayTimers?.forEach(clearTimeout);
    if (r.delayedRelayTimers) r.delayedRelayTimers.length = 0;
    logDiagnostic('INFO', 'transmission.native.ice', 'Native receiver route retired', {
      routeId: r.id,
      mediaId: r.descriptor.id,
      elapsedMs: Math.round(performance.now() - r.started),
      connection: r.pc?.connectionState,
      ice: r.pc?.iceConnectionState,
      gathering: r.pc?.iceGatheringState,
      decoded: r.verifiedFrames === true,
      video: r.videoStats,
      sampleAgeMs: r.sampledAt === undefined ? null : Math.round(performance.now() - r.sampledAt),
      routes: r.iceSummary ?? { status: 'not_sampled' },
    });
    this.incoming.delete(this.key(r.peer, r.descriptor.id));
    clearInterval(r.timer);
    this.releaseProbe(r);
    r.pc?.close();
  }
  private releaseProbe(r: Incoming): void {
    if (!r.probe) return;
    r.probe.pause();
    r.probe.srcObject = null;
    r.probe.remove?.();
    r.probe = undefined;
  }
  public hasOutgoing(peer: string, mediaId: string): boolean {
    return this.outgoing.has(this.key(peer, mediaId));
  }
  /** Browser video is published while this native route negotiates. */
  public bridging(peer: string, mediaId: string): boolean {
    const route = this.outgoing.get(this.key(peer, mediaId));
    return route?.bridged === true && !route.ready;
  }
  public sending(peer: string, mediaId: string): boolean {
    return this.outgoing.get(this.key(peer, mediaId))?.ready === true;
  }
  public recentlyConfirmed(peer: string, mediaId: string, graceMs = 4000): boolean {
    const route = this.outgoing.get(this.key(peer, mediaId));
    return Boolean(route?.ready && route.readyAt !== undefined && performance.now() - route.readyAt < graceMs);
  }
  public receiving(peer: string, mediaId: string): boolean {
    return this.incoming.get(this.key(peer, mediaId))?.verifiedFrames === true;
  }
  /** Sends binary remote-control frames directly over the native Rust WebRTC connection when open. */
  public sendRemoteControlFrame(peer: string, mediaId: string, lane: 'datagram' | 'input', frame: Uint8Array): boolean {
    const route = this.incoming.get(this.key(peer, mediaId));
    if (!route?.verifiedFrames) return false;
    const channel = lane === 'datagram' ? route.rcDatagram : route.rcInput;
    if (!channel || channel.readyState !== 'open') return false;
    if (channel.bufferedAmount > (lane === 'datagram' ? 8192 : 16384)) return false;
    try {
      channel.send(frame);
      return true;
    } catch {
      return false;
    }
  }
  public isBlocked(peer: string, mediaId: string): boolean {
    return this.blocked.has(this.key(peer, mediaId));
  }
  public clearBlocked(mediaId?: string, peer?: string): void {
    for (const key of this.blocked) {
      if ((!peer || key.startsWith(`${peer}/`)) && (!mediaId || key.endsWith(`/${mediaId}`))) {
        this.blocked.delete(key);
        this.cancelRetry(key);
      }
    }
  }
  public update(mediaId: string, bitrate: number): void {
    for (const r of this.outgoing.values())
      if (r.descriptor.id === mediaId) {
        r.descriptor = { ...r.descriptor, bitrate };
        void invoke('set_native_video_bitrate', {
          id: r.id,
          feedbackToken: r.source.feedbackToken,
          bitrate: Math.round(bitrate * 1000),
        }).catch(() => this.fail(r));
      }
  }
  public stop(mediaId?: string, peer?: string): void {
    for (const key of [...this.retries.keys()])
      if ((!peer || key.startsWith(`${peer}/`)) && (!mediaId || key.endsWith(`/${mediaId}`))) this.cancelRetry(key);
    for (const r of this.outgoing.values())
      if ((!mediaId || r.descriptor.id === mediaId) && (!peer || r.peer === peer)) this.closeOutgoing(r, true);
    for (const r of this.incoming.values())
      if (!(!peer && mediaId) && (!mediaId || r.descriptor.id === mediaId) && (!peer || r.peer === peer))
        this.closeIncoming(r);
  }
  public close(): void {
    this.stop();
    this.blocked.clear();
    this.closed = true;
    this.unlisten?.();
  }
  public receiver(peer: string, mediaId: string): RTCPeerConnection | undefined {
    const route = this.incoming.get(this.key(peer, mediaId));
    return route?.verifiedFrames ? route.pc : undefined;
  }
  private lowLatencyPeers = new Set<string>();
  public tunePeerJitterBuffer(peer: string, lowLatency: boolean): void {
    if (lowLatency) this.lowLatencyPeers.add(peer);
    else this.lowLatencyPeers.delete(peer);
    for (const route of this.incoming.values()) {
      if (route.peer === peer && route.pc) {
        MediaCoordinator.tuneReceiverJitterBuffer(route.pc, lowLatency);
      }
    }
  }
  public async senderStats(mediaId: string): Promise<NativeSenderStats[]> {
    // Pending native routes must not hide active browser statistics. Teardown
    // can also finish while an IPC sample is in flight.
    const samples = await Promise.all(
      [...this.outgoing.values()]
        .filter((r) => r.descriptor.id === mediaId && r.ready)
        .map(async (r) => {
          try {
            const stats = await invoke<NativeSenderStats>('get_native_video_stats', {
              id: r.id,
              feedbackToken: r.source.feedbackToken,
            });
            return this.current(r) ? stats : undefined;
          } catch (error) {
            if (this.current(r)) throw error;
            return undefined;
          }
        }),
    );
    return samples.filter((stats): stats is NativeSenderStats => stats !== undefined);
  }
}

function isTransientRouteFailure(route: Outgoing, reason: string, error: unknown): boolean {
  if (reason === 'receiver_rejected') return typeof error === 'string' && TRANSIENT_ROUTE_REJECTIONS.has(error);
  // An answered route that never connected or was never confirmed; receivers that cannot decode
  // reject it themselves, and unanswered offers usually mean an older peer.
  return (reason === 'setup_timeout' || reason === 'first_video_timeout') && route.answered;
}

export function validNativeSignal(value: unknown): value is Signal {
  const s = value as Signal;
  if (
    !s ||
    typeof s !== 'object' ||
    typeof s.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(s.id) ||
    typeof s.mediaId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(s.mediaId)
  )
    return false;
  if (s.kind === 'offer')
    return (
      typeof s.sdp === 'string' &&
      s.sdp.length <= 128 * 1024 &&
      validStreamDescriptors([s.descriptor]) &&
      s.descriptor?.id === s.mediaId
    );
  if (s.kind === 'answer') return typeof s.sdp === 'string' && s.sdp.length <= 128 * 1024;
  if (s.kind === 'ice')
    return !!s.candidate && typeof s.candidate.candidate === 'string' && s.candidate.candidate.length <= 4096;
  return (
    s.kind === 'stop' ||
    s.kind === 'ready' ||
    (s.kind === 'reject' &&
      (s.reason === undefined || (typeof s.reason === 'string' && /^[a-z_]{1,100}$/.test(s.reason))))
  );
}
