export interface SubProcessItem {
  pid: number;
  window_title?: string;
  has_audio?: boolean;
  is_root?: boolean;
  role?: string;
  stable_id?: string;
}

export interface ProcessItem {
  pid: number;
  name: string;
  window_title?: string;
  exe_path?: string;
  is_likely_chat_or_voice: boolean;
  icon_base64?: string;
  sub_processes?: SubProcessItem[];
}

export interface MonitorSource {
  id: string;
  name: string;
  width: number;
  height: number;
  is_primary: boolean;
  left?: number;
  top?: number;
  thumbnail?: string;
}

export interface WindowSource {
  id: string;
  title: string;
  process_name: string;
  pid: number;
  hwnd?: number;
  width: number;
  height: number;
  thumbnail?: string;
}

export interface ScreenSourcesResponse {
  monitors: MonitorSource[];
  windows: WindowSource[];
}

export type AppPlatform = 'desktop' | 'web' | 'mobile';

export interface PeerInfo {
  nicknameStyle?: import('./profile/nickname_style').NicknameStyle;
  id: string;
  publicKey?: string;
  username: string;
  connectionState: 'connected' | 'connecting' | 'disconnected';
  joinedAt: number;
  isCreator?: boolean;
  isAdmin?: boolean;
  platform?: AppPlatform;
}

export interface StreamWatcher {
  nicknameStyle?: import('./profile/nickname_style').NicknameStyle;
  peerId: string;
  username: string;
  isSelf?: boolean;
}

export interface RoomSlotInfo {
  ownerPeerId?: string;
  ownerPublicKey?: string;
  mediaId?: string;
  mediaKind?: import('./media/media_streams').MediaKind;
  mediaLabel?: string;
  pointerEligible?: boolean;
  peerId: string;
  senderName: string;
  stream: MediaStream | null;
  isStreaming: boolean;
  isLocal: boolean;
  color: string;
  connectionState?: PeerInfo['connectionState'];
  watchers?: StreamWatcher[];
  platform?: AppPlatform;
}

export interface ActiveStreamInfo {
  peerId: string;
  senderName: string;
  stream: MediaStream;
  isLocal: boolean;
}

export interface PeerStatsInfo {
  pingMs: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  bitrateKbps: number | null;
  connectionType: string;
  /** Video encoder producing the stream: the local one, or the streamer's as it reported. */
  encoder?: import('./media/codec_info').CodecInfo | null;
  /** Video decoder this client uses for a received stream. */
  decoder?: import('./media/codec_info').CodecInfo | null;
  /** Average time a received frame spent buffered and decoding since the previous sample. */
  videoDelayMs?: number | null;
}

export interface ChatReplyReference {
  id: string;
  sender: string;
  text: string;
}

export interface ChatMessage {
  id: string;
  sender: string;
  text: string;
  /** `sha256` is empty when the author skipped it on a large file. */
  file?: { name: string; size: number; sha256: string; isImage: boolean };
  timestamp: number;
  logicalOrder?: number;
  authorId?: string;
  authorKey?: string;
  signature?: string;
  revision?: number;
  editedAt?: number;
  deletedAt?: number;
  replyTo?: ChatReplyReference;
  isHost?: boolean;
  isSystem?: boolean;
  systemType?: 'join' | 'leave' | 'info' | 'generic' | 'stream-start' | 'stream-stop' | 'app-start' | 'app-stop';
  systemActor?: string;
  systemRoom?: string;
  systemAppKind?: string;
}

export interface TurnConfig {
  enabled: boolean;
  url?: string;
  username?: string;
  credential?: string;
  forceRelay?: boolean;
  fallbackEnabled?: boolean;
  /** True when credentials came from automatic first-party fallback rather than manual user config. */
  automatic?: boolean;
}

export interface ResolutionConfig {
  width: number;
  height: number;
  label: string;
}

export interface AudioStreamPayload {
  pcm_base64: string;
  sample_rate: number;
  channels: number;
  rms_level: number;
  timestamp_us?: number;
}

export interface PeerAudioSinkState {
  audioCtx: AudioContext;
  source: MediaStreamAudioSourceNode | null;
  gainNode: GainNode;
  streamId: string;
  volume: number;
  isMuted: boolean;
}

export type ThemeMode = 'dark' | 'light' | 'system';
export type StreamFilterMode = 'all' | 'streaming' | 'watching';

export type RendezvousTransport = 'mqtt' | 'nostr' | 'torrent';
export type SignalingTransport = RendezvousTransport | 'lan';

export interface SignalingStatus {
  activeTransport: SignalingTransport;
  availableTransports: SignalingTransport[];
  connectedPeers: string[];
  latencyMs: number;
}

export interface TransportStatusInfo {
  activeTransport: SignalingTransport;
  connectedRelays: number;
  totalRelays: number;
  isFailingOver: boolean;
  lastFailoverTime?: number;
}

export interface StreamStatusPayload {
  revision?: number;
  streams?: import('./media/media_streams').StreamDescriptor[];
  isStreaming: boolean;
  senderName?: string;
  streamId?: string;
  videoTrackId?: string;
  audioTrackId?: string;
  hasAudio?: boolean;
  width?: number;
  height?: number;
  fps?: number;
  bitrateKbps?: number;
  timestamp: number;
}

export interface StreamRequestPayload {
  request: boolean;
  broadcasterId: string;
  requesterId: string;
  reason?: 'initial_join' | 'stream_resumed' | 'track_ended_recovery';
  missingVideo?: boolean;
  missingAudio?: boolean;
}

export interface VideoSourceOptions {
  mode: 'gpu_direct' | 'native_window' | 'native_monitor';
  sourceId?: string;
  frameRate: number;
  resolution?: { width: number; height: number };
  cursor?: boolean;
  preferSurface?: 'monitor' | 'window';
  quality?: number;
}

export interface VideoCaptureBridge {
  startCapture(options: VideoSourceOptions): Promise<MediaStream>;
  stopCapture(): Promise<void>;
  listSources(): Promise<Array<{ id: string; name: string; thumbnail?: string }>>;
  onFallbackNeeded: ((reason: string, stream?: MediaStream) => void) | null;
}
