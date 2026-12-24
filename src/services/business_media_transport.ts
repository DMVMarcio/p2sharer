import {
  ConnectionQuality,
  ConnectionState,
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  type LocalTrack,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
} from 'livekit-client';
import { logDiagnostic } from '../core/logger.ts';
import { BUSINESS_ROOM_APP_TOPIC, BusinessRoomAppChannel } from './business_room_app_channel.ts';

/** A video the transport renders itself, so it can match what it downloads to the size on screen. */
export interface BusinessVideoSource {
  attach(element: HTMLVideoElement): unknown;
  detach(element: HTMLVideoElement): unknown;
}

export interface BusinessParticipant {
  identity: string;
  name: string;
  isLocal: boolean;
  isGuest: boolean;
  canModerate: boolean;
  isSpeaking: boolean;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenEnabled: boolean;
  cameraTrack: BusinessVideoSource | null;
  screenTrack: BusinessVideoSource | null;
}

export interface BusinessChatMessage {
  id: string;
  senderIdentity: string;
  senderName: string;
  isLocal: boolean;
  text: string;
  sentAt: number;
}

export interface BusinessCaptureState {
  recording: boolean;
  transcription: boolean;
}

export type BusinessDisconnectCause = 'left' | 'removed' | 'ended' | 'lost';

export interface BusinessTransportListeners {
  onParticipantsChanged(participants: BusinessParticipant[]): void;
  /** Who is really in the room: never fired for the changes a reconnection goes through. */
  onPresenceSettled(participants: BusinessParticipant[]): void;
  onChatMessage(message: BusinessChatMessage): void;
  onAppEvent(event: unknown, sender: string): void;
  onCaptureChanged(state: BusinessCaptureState): void;
  onReconnecting(active: boolean): void;
  onDisconnected(cause: BusinessDisconnectCause): void;
}

const CAMERA_MAX_KBPS = 1700;
const SCREEN_MAX_KBPS = 4000;

const PARTICIPANT_EVENTS = [
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.TrackUnpublished,
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.ActiveSpeakersChanged,
] as const;

function toCause(reason?: DisconnectReason): BusinessDisconnectCause {
  if (reason === DisconnectReason.CLIENT_INITIATED) return 'left';
  if (reason === DisconnectReason.PARTICIPANT_REMOVED) return 'removed';
  if (reason === DisconnectReason.ROOM_DELETED) return 'ended';
  return 'lost';
}

function readMetadata(metadata: string | undefined): Record<string, unknown> {
  try {
    return (JSON.parse(metadata || '{}') ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function toCapture(metadata: string | undefined): BusinessCaptureState {
  const { recording, transcription } = readMetadata(metadata);
  return { recording: recording === true, transcription: transcription === true };
}

function toView(participant: Participant): BusinessParticipant {
  // Signed by the workspace server, so participants cannot grant themselves a role.
  const access = readMetadata(participant.metadata);
  const live = (source: Track.Source) => {
    const publication = participant.getTrackPublication(source);
    return publication && !publication.isMuted ? (publication.track ?? null) : null;
  };
  return {
    identity: participant.identity,
    name: participant.name || participant.identity,
    isLocal: participant.isLocal,
    isGuest: access.role === 'guest',
    canModerate: access.canModerate === true,
    isSpeaking: participant.isSpeaking,
    micEnabled: participant.isMicrophoneEnabled,
    cameraEnabled: participant.isCameraEnabled,
    screenEnabled: participant.isScreenShareEnabled,
    cameraTrack: live(Track.Source.Camera),
    screenTrack: live(Track.Source.ScreenShare),
  };
}

/** Media connection of a server-hosted workspace room. */
export class BusinessMediaTransport {
  private readonly room: Room;
  private readonly listeners: BusinessTransportListeners;
  private readonly maxVideoBitrateKbps: number;
  private readonly audioElements = new Map<HTMLMediaElement, string>();
  private readonly participantVolumes = new Map<string, number>();
  private deafened = false;
  private settlingPresence = false;
  private connectedAt = 0;
  private reconnectingSince = 0;
  private outputDeviceId = 'default';
  private customScreenTracks: LocalTrack[] = [];
  private customScreenCleanup: (() => void) | null = null;
  private customCameraTrack: LocalTrack | null = null;
  private customCameraCleanup: (() => void) | null = null;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private readonly appChannel = new BusinessRoomAppChannel(async (packet, target) => {
    await this.room.localParticipant.publishData(packet, {
      reliable: true,
      topic: BUSINESS_ROOM_APP_TOPIC,
      destinationIdentities: target ? [target] : undefined,
    });
  });

  constructor(listeners: BusinessTransportListeners, maxVideoBitrateKbps = SCREEN_MAX_KBPS) {
    this.listeners = listeners;
    this.maxVideoBitrateKbps = maxVideoBitrateKbps;
    this.room = new Room({
      adaptiveStream: true,
      dynacast: true,
      publishDefaults: {
        videoEncoding: { maxBitrate: Math.min(CAMERA_MAX_KBPS, maxVideoBitrateKbps) * 1000, maxFramerate: 30 },
        screenShareEncoding: { maxBitrate: Math.min(SCREEN_MAX_KBPS, maxVideoBitrateKbps) * 1000, maxFramerate: 60 },
      },
    });
    const { room } = this;
    for (const event of PARTICIPANT_EVENTS) room.on(event, this.emitParticipants);
    room
      .on(RoomEvent.TrackSubscribed, this.playAudio)
      .on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach(this.dropAudio))
      .on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
        if (topic !== BUSINESS_ROOM_APP_TOPIC) return this.receiveChat(payload, participant);
        const event = participant && this.appChannel.receive(payload, participant.identity);
        if (participant && event !== undefined) listeners.onAppEvent(event, participant.identity);
      })
      .on(RoomEvent.ParticipantDisconnected, (participant) => {
        this.appChannel.forget(participant.identity);
        this.participantVolumes.delete(participant.identity);
      })
      .on(RoomEvent.RoomMetadataChanged, (metadata) => listeners.onCaptureChanged(toCapture(metadata)))
      .on(RoomEvent.Reconnecting, () => {
        this.reconnectingSince = performance.now();
        logDiagnostic('WARN', 'business.room', 'Connection lost; reconnecting', { afterMs: this.connectedFor() });
        listeners.onReconnecting(true);
      })
      .on(RoomEvent.Reconnected, () => {
        logDiagnostic('INFO', 'business.room', 'Connection restored', {
          elapsedMs: Math.round(performance.now() - this.reconnectingSince),
        });
        listeners.onReconnecting(false);
        this.emitParticipants();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        const expected = reason === DisconnectReason.CLIENT_INITIATED;
        logDiagnostic(expected ? 'INFO' : 'WARN', 'business.room', 'Room disconnected', {
          reason: reason === undefined ? 'unknown' : DisconnectReason[reason],
          afterMs: this.connectedFor(),
        });
        this.cleanupCustomMedia();
        for (const el of this.audioElements.keys()) el.remove();
        this.audioElements.clear();
        listeners.onDisconnected(toCause(reason));
      });
    this.logMediaEvents();
  }

  async connect(endpointUrl: string, token: string): Promise<void> {
    const startedAt = performance.now();
    try {
      // Workspace rooms never connect computers directly: all media crosses the server relay.
      await this.room.connect(endpointUrl, token, { rtcConfig: { iceTransportPolicy: 'relay' } });
    } catch (error) {
      logDiagnostic('ERROR', 'business.room', 'Could not connect to the room', {
        elapsedMs: Math.round(performance.now() - startedAt),
        error,
      });
      throw error;
    }
    this.connectedAt = performance.now();
    logDiagnostic('INFO', 'business.room', 'Room connected', {
      elapsedMs: Math.round(this.connectedAt - startedAt),
      others: this.room.remoteParticipants.size,
      maxVideoBitrateKbps: this.maxVideoBitrateKbps,
    });
    this.listeners.onCaptureChanged(toCapture(this.room.metadata));
    this.emitParticipants();
  }

  async disconnect(): Promise<void> {
    this.cleanupCustomMedia();
    await this.room.disconnect();
  }

  async setMicrophoneEnabled(enabled: boolean): Promise<void> {
    if (enabled && this.deafened) {
      this.setDeafened(false);
    }
    await this.room.localParticipant.setMicrophoneEnabled(enabled);
  }

  async setCameraEnabled(enabled: boolean): Promise<void> {
    if (!enabled && this.customCameraTrack) {
      await this.stopCustomCamera();
      return;
    }
    await this.room.localParticipant.setCameraEnabled(enabled);
  }

  async setScreenShareEnabled(enabled: boolean): Promise<void> {
    if (!enabled && this.customScreenTracks.length > 0) {
      await this.stopCustomScreenShare();
      return;
    }
    await this.room.localParticipant.setScreenShareEnabled(enabled);
  }

  async publishCustomScreenTrack(
    videoTrack: MediaStreamTrack,
    audioTrack: MediaStreamTrack | null,
    bitrateKbps: number,
    fps: number,
    cleanup: () => void,
  ): Promise<void> {
    await this.stopCustomScreenShare();
    const effectiveBitrate = Math.min(Math.max(500, bitrateKbps), this.maxVideoBitrateKbps) * 1000;
    const lkVideo = new LocalVideoTrack(videoTrack, undefined, false);
    await this.room.localParticipant.publishTrack(lkVideo, {
      source: Track.Source.ScreenShare,
      simulcast: false,
      screenShareEncoding: {
        maxBitrate: effectiveBitrate,
        maxFramerate: Math.min(60, Math.max(15, fps)),
      },
    });
    const published: LocalTrack[] = [lkVideo];
    if (audioTrack) {
      const lkAudio = new LocalAudioTrack(audioTrack, undefined, false);
      await this.room.localParticipant.publishTrack(lkAudio, {
        source: Track.Source.ScreenShareAudio,
        dtx: false,
      });
      published.push(lkAudio);
    }
    this.customScreenTracks = published;
    this.customScreenCleanup = cleanup;
    videoTrack.addEventListener('ended', () => {
      void this.stopCustomScreenShare();
    });
    this.emitParticipants();
  }

  async stopCustomScreenShare(): Promise<void> {
    const tracks = this.customScreenTracks;
    this.customScreenTracks = [];
    const cleanup = this.customScreenCleanup;
    this.customScreenCleanup = null;
    for (const track of tracks) {
      try {
        await this.room.localParticipant.unpublishTrack(track, true);
      } catch {
        // ignore if already disconnected
      }
      track.stop();
    }
    try {
      cleanup?.();
    } catch {
      // ignore cleanup errors
    }
    this.emitParticipants();
  }

  async publishCustomCameraTrack(
    videoTrack: MediaStreamTrack,
    bitrateKbps: number,
    fps: number,
    cleanup: () => void,
  ): Promise<void> {
    await this.stopCustomCamera();
    try {
      await this.room.localParticipant.setCameraEnabled(false);
    } catch {
      // ignore
    }
    const effectiveBitrate = Math.min(Math.max(400, bitrateKbps), this.maxVideoBitrateKbps) * 1000;
    const lkVideo = new LocalVideoTrack(videoTrack, undefined, false);
    await this.room.localParticipant.publishTrack(lkVideo, {
      source: Track.Source.Camera,
      videoEncoding: {
        maxBitrate: effectiveBitrate,
        maxFramerate: Math.min(60, Math.max(15, fps)),
      },
    });
    this.customCameraTrack = lkVideo;
    this.customCameraCleanup = cleanup;
    videoTrack.addEventListener('ended', () => {
      void this.stopCustomCamera();
    });
    this.emitParticipants();
  }

  async stopCustomCamera(): Promise<void> {
    const track = this.customCameraTrack;
    this.customCameraTrack = null;
    const cleanup = this.customCameraCleanup;
    this.customCameraCleanup = null;
    if (track) {
      try {
        await this.room.localParticipant.unpublishTrack(track, true);
      } catch {
        // ignore
      }
      track.stop();
    }
    try {
      cleanup?.();
    } catch {
      // ignore
    }
    this.emitParticipants();
  }

  setDeafened(deafened: boolean): void {
    this.deafened = deafened;
    for (const element of this.audioElements.keys()) {
      element.muted = deafened;
    }
    if (deafened && this.room.localParticipant.isMicrophoneEnabled) {
      void this.room.localParticipant.setMicrophoneEnabled(false).catch(() => {});
    }
  }

  getDeafened(): boolean {
    return this.deafened;
  }

  setParticipantVolume(identity: string, volumePercent: number): void {
    const clamped = Math.max(0, Math.min(100, Math.round(volumePercent)));
    this.participantVolumes.set(identity, clamped);
    for (const [element, owner] of this.audioElements.entries()) {
      if (owner === identity) {
        element.volume = clamped / 100;
      }
    }
  }

  getParticipantVolume(identity: string): number {
    return this.participantVolumes.get(identity) ?? 100;
  }

  async switchAudioInput(deviceId: string): Promise<void> {
    if (!deviceId || deviceId === 'default') return;
    await this.room.switchActiveDevice('audioinput', deviceId);
  }

  async switchAudioOutput(deviceId: string): Promise<void> {
    this.outputDeviceId = deviceId || 'default';
    if (deviceId && deviceId !== 'default') {
      await this.room.switchActiveDevice('audiooutput', deviceId).catch(() => {});
    }
    for (const element of this.audioElements.keys()) {
      const sinkEl = element as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
      if (typeof sinkEl.setSinkId === 'function') {
        void sinkEl.setSinkId(this.outputDeviceId === 'default' ? '' : this.outputDeviceId).catch(() => {});
      }
    }
  }

  async sendChat(text: string): Promise<string> {
    const message = { type: 'chat', id: crypto.randomUUID(), text, sentAt: new Date().toISOString() };
    const local = this.room.localParticipant;
    await local.publishData(this.encoder.encode(JSON.stringify(message)), { reliable: true });
    this.listeners.onChatMessage({
      id: message.id,
      senderIdentity: local.identity,
      senderName: local.name || local.identity,
      isLocal: true,
      text,
      sentAt: Date.parse(message.sentAt),
    });
    return message.id;
  }

  sendAppEvent(event: unknown, target?: string): Promise<void> {
    return this.appChannel.send(event, target);
  }

  private connectedFor(): number | undefined {
    return this.connectedAt ? Math.round(performance.now() - this.connectedAt) : undefined;
  }

  /** Participants are left unnamed; sources and reasons are enough to see which media failed. */
  private logMediaEvents(): void {
    const { room } = this;
    room
      .on(RoomEvent.LocalTrackPublished, ({ source, mimeType, dimensions }) =>
        logDiagnostic('INFO', 'business.media', 'Published local media', { source, mimeType, dimensions }),
      )
      .on(RoomEvent.LocalTrackUnpublished, ({ source }) =>
        logDiagnostic('INFO', 'business.media', 'Stopped local media', { source }),
      )
      .on(RoomEvent.TrackSubscribed, (_track, { source, mimeType }) =>
        logDiagnostic('INFO', 'business.media', 'Receiving remote media', { source, mimeType }),
      )
      .on(RoomEvent.TrackSubscriptionFailed, (_trackSid, _participant, reason) =>
        logDiagnostic('WARN', 'business.media', 'Could not receive remote media', { reason }),
      )
      .on(RoomEvent.MediaDevicesError, (error) =>
        logDiagnostic('ERROR', 'business.media', 'Could not use a microphone, camera or screen', { error }),
      )
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (!room.canPlaybackAudio) logDiagnostic('WARN', 'business.media', 'Audio playback is blocked');
      })
      .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
        if (participant.isLocal && (quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost))
          logDiagnostic('WARN', 'business.room', 'Own connection degraded', { quality });
      });
  }

  private cleanupCustomMedia(): void {
    for (const track of this.customScreenTracks) track.stop();
    this.customScreenTracks = [];
    try {
      this.customScreenCleanup?.();
    } catch {
      // ignore
    }
    this.customScreenCleanup = null;

    this.customCameraTrack?.stop();
    this.customCameraTrack = null;
    try {
      this.customCameraCleanup?.();
    } catch {
      // ignore
    }
    this.customCameraCleanup = null;
  }

  private participants(): BusinessParticipant[] {
    const { localParticipant, remoteParticipants } = this.room;
    return [localParticipant, ...remoteParticipants.values()].map(toView);
  }

  private readonly emitParticipants = (): void => {
    this.listeners.onParticipantsChanged(this.participants());
    if (this.settlingPresence) return;
    this.settlingPresence = true;
    // LiveKit drops everyone right before announcing a reconnection, and fires "unsubscribed"
    // before removing the track, so presence is only read once the current event is over.
    queueMicrotask(() => {
      this.settlingPresence = false;
      if (this.room.state === ConnectionState.Connected) this.listeners.onPresenceSettled(this.participants());
    });
  };

  private readonly playAudio = (
    track: RemoteTrack,
    _publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ): void => {
    if (track.kind !== Track.Kind.Audio) return;
    const element = track.attach();
    element.hidden = true;
    element.muted = this.deafened;
    element.volume = this.getParticipantVolume(participant.identity) / 100;
    const sinkEl = element as HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };
    if (this.outputDeviceId !== 'default' && typeof sinkEl.setSinkId === 'function') {
      void sinkEl.setSinkId(this.outputDeviceId).catch(() => {});
    }
    document.body.appendChild(element);
    this.audioElements.set(element, participant.identity);
  };

  private readonly dropAudio = (element: HTMLMediaElement): void => {
    if (this.audioElements.delete(element)) element.remove();
  };

  private receiveChat(payload: Uint8Array, participant?: Participant): void {
    try {
      const data = JSON.parse(this.decoder.decode(payload)) as Record<string, unknown>;
      if (data.type !== 'chat' || typeof data.text !== 'string' || !data.text) return;
      const sentAt = typeof data.sentAt === 'string' ? Date.parse(data.sentAt) : NaN;
      this.listeners.onChatMessage({
        id: typeof data.id === 'string' ? data.id : crypto.randomUUID(),
        senderIdentity: participant?.identity ?? '',
        senderName: participant?.name || participant?.identity || '',
        isLocal: false,
        text: data.text,
        sentAt: Number.isNaN(sentAt) ? Date.now() : sentAt,
      });
    } catch {
      // Ignore malformed packets
    }
  }
}
