import { DisconnectReason, Room, RoomEvent, Track, type Participant, type RemoteTrack } from 'livekit-client';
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
  private readonly audioElements = new Set<HTMLMediaElement>();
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
    this.room = new Room({
      adaptiveStream: true,
      dynacast: true,
      publishDefaults: {
        videoEncoding: { maxBitrate: Math.min(CAMERA_MAX_KBPS, maxVideoBitrateKbps) * 1000, maxFramerate: 30 },
        screenShareEncoding: { maxBitrate: Math.min(SCREEN_MAX_KBPS, maxVideoBitrateKbps) * 1000, maxFramerate: 30 },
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
      .on(RoomEvent.ParticipantDisconnected, (participant) => this.appChannel.forget(participant.identity))
      .on(RoomEvent.RoomMetadataChanged, (metadata) => listeners.onCaptureChanged(toCapture(metadata)))
      .on(RoomEvent.Reconnecting, () => listeners.onReconnecting(true))
      .on(RoomEvent.Reconnected, () => {
        listeners.onReconnecting(false);
        this.emitParticipants();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        this.audioElements.forEach(this.dropAudio);
        listeners.onDisconnected(toCause(reason));
      });
  }

  async connect(endpointUrl: string, token: string): Promise<void> {
    // Workspace rooms never connect computers directly: all media crosses the server relay.
    await this.room.connect(endpointUrl, token, { rtcConfig: { iceTransportPolicy: 'relay' } });
    this.listeners.onCaptureChanged(toCapture(this.room.metadata));
    this.emitParticipants();
  }

  async disconnect(): Promise<void> {
    await this.room.disconnect();
  }

  async setMicrophoneEnabled(enabled: boolean): Promise<void> {
    await this.room.localParticipant.setMicrophoneEnabled(enabled);
  }

  async setCameraEnabled(enabled: boolean): Promise<void> {
    await this.room.localParticipant.setCameraEnabled(enabled);
  }

  async setScreenShareEnabled(enabled: boolean): Promise<void> {
    await this.room.localParticipant.setScreenShareEnabled(enabled);
  }

  async sendChat(text: string): Promise<void> {
    const message = { type: 'chat', id: crypto.randomUUID(), text, sentAt: new Date().toISOString() };
    const local = this.room.localParticipant;
    await local.publishData(this.encoder.encode(JSON.stringify(message)), { reliable: true });
    this.listeners.onChatMessage({
      id: message.id,
      senderName: local.name || local.identity,
      isLocal: true,
      text,
      sentAt: Date.parse(message.sentAt),
    });
  }

  sendAppEvent(event: unknown, target?: string): Promise<void> {
    return this.appChannel.send(event, target);
  }

  private readonly emitParticipants = (): void => {
    const { localParticipant, remoteParticipants } = this.room;
    this.listeners.onParticipantsChanged([localParticipant, ...remoteParticipants.values()].map(toView));
  };

  private readonly playAudio = (track: RemoteTrack): void => {
    if (track.kind !== Track.Kind.Audio) return;
    const element = track.attach();
    element.hidden = true;
    document.body.appendChild(element);
    this.audioElements.add(element);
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
