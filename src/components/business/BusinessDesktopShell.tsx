import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from 'livekit-client';
import {
  Copy,
  ExternalLink,
  Lock,
  LogIn,
  Mic,
  MicOff,
  Minus,
  MonitorUp,
  PhoneOff,
  Send,
  ShieldCheck,
  Square,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  applyNativeBusinessBrand,
  resolveBusinessBranding,
  type BusinessWorkspaceConfig,
  type ResolvedBusinessBranding,
} from '../../services/business_workspace';

interface VideoTile {
  id: string;
  identity: string;
  name: string;
  track: MediaStreamTrack;
  isLocal: boolean;
  isScreen: boolean;
}

interface ChatItem {
  id: string;
  sender: string;
  text: string;
  at: string;
}

function TrackVideo({ track, muted }: { track: MediaStreamTrack; muted: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = new MediaStream([track]);
    return () => {
      el.srcObject = null;
    };
  }, [track]);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted={muted}
      style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#05070c', borderRadius: 10 }}
    />
  );
}

function TrackAudio({ track }: { track: MediaStreamTrack }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = new MediaStream([track]);
    return () => {
      el.srcObject = null;
    };
  }, [track]);
  return <audio ref={ref} autoPlay />;
}

function extractRoomCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    const parts = u.pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? trimmed;
  } catch {
    return trimmed;
  }
}

export const BusinessDesktopShell: React.FC<{ config: BusinessWorkspaceConfig }> = ({ config }) => {
  const nativeWindow = useMemo(() => (isTauri() ? getCurrentWindow() : null), []);
  const [maximized, setMaximized] = useState(false);
  const [branding, setBranding] = useState<ResolvedBusinessBranding>({
    orgSlug: config.orgSlug,
    brandName: config.brandName || config.orgSlug,
    accentColor: config.accentColor || '#6c7bff',
    logoUrl: config.logoUrl || null,
    welcomeMessage: null,
    themeMode: 'dark',
  });

  const [roomInput, setRoomInput] = useState('');
  const [displayName, setDisplayName] = useState(() => localStorage.getItem('business_display_name') ?? '');
  const [password, setPassword] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [connectedRoom, setConnectedRoom] = useState<Room | null>(null);
  const [activeRoomTitle, setActiveRoomTitle] = useState('');
  const [enabledApps, setEnabledApps] = useState<string[]>([]);
  const [videoTiles, setVideoTiles] = useState<VideoTile[]>([]);
  const [audioTracks, setAudioTracks] = useState<Array<{ id: string; track: MediaStreamTrack }>>([]);
  const [micOn, setMicOn] = useState(false);
  const [camOn, setCamOn] = useState(false);
  const [screenOn, setScreenOn] = useState(false);
  const [chat, setChat] = useState<ChatItem[]>([]);
  const [chatInput, setChatInput] = useState('');

  useEffect(() => {
    let active = true;
    void resolveBusinessBranding(config).then((resolved) => {
      if (!active) return;
      setBranding(resolved);
      void applyNativeBusinessBrand(resolved);
    });
    return () => {
      active = false;
    };
  }, [config]);

  useEffect(() => {
    return () => {
      connectedRoom?.disconnect();
    };
  }, [connectedRoom]);

  const rebuildTracks = (room: Room) => {
    const videos: VideoTile[] = [];
    const audios: Array<{ id: string; track: MediaStreamTrack }> = [];

    for (const pub of room.localParticipant.videoTrackPublications.values()) {
      const t = pub.track?.mediaStreamTrack;
      if (t) {
        videos.push({
          id: `local-${pub.trackSid || pub.source}`,
          identity: room.localParticipant.identity,
          name: room.localParticipant.name || displayName || 'You',
          track: t,
          isLocal: true,
          isScreen: pub.source === Track.Source.ScreenShare,
        });
      }
    }

    for (const participant of room.remoteParticipants.values()) {
      for (const pub of participant.trackPublications.values()) {
        const track = pub.track as RemoteTrack | undefined;
        const msTrack = track?.mediaStreamTrack;
        if (!msTrack) continue;
        if (pub.kind === Track.Kind.Video) {
          videos.push({
            id: `${participant.identity}-${pub.trackSid}`,
            identity: participant.identity,
            name: participant.name || participant.identity,
            track: msTrack,
            isLocal: false,
            isScreen: pub.source === Track.Source.ScreenShare,
          });
        } else if (pub.kind === Track.Kind.Audio) {
          audios.push({ id: `${participant.identity}-${pub.trackSid}`, track: msTrack });
        }
      }
    }

    setVideoTiles(videos);
    setAudioTracks(audios);
  };

  const handleJoin = async (e: FormEvent) => {
    e.preventDefault();
    const code = extractRoomCode(roomInput);
    const name = displayName.trim();
    if (!code || !name) {
      setError('Informe o código/link da sala e seu nome.');
      return;
    }
    localStorage.setItem('business_display_name', name);
    setConnecting(true);
    setError(null);

    try {
      const apiBase = config.apiBaseUrl.replace(/\/$/, '');
      const res = await fetch(
        `${apiBase}/api/v1/join/${encodeURIComponent(branding.orgSlug)}/${encodeURIComponent(code)}/session`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            participantName: name,
            password: password.trim() || undefined,
          }),
        },
      );
      const json = (await res.json()) as {
        success?: boolean;
        error?: { message?: string };
        data?: {
          wsUrl: string;
          token: string;
          roomTitle?: string;
          enabledApps?: string[];
        };
      };
      if (!res.ok || !json.data?.wsUrl || !json.data?.token) {
        throw new Error(json.error?.message || `HTTP ${res.status}`);
      }

      const room = new Room({ adaptiveStream: true, dynacast: true });
      const sync = () => rebuildTracks(room);

      room
        .on(RoomEvent.TrackSubscribed, sync)
        .on(RoomEvent.TrackUnsubscribed, sync)
        .on(RoomEvent.LocalTrackPublished, sync)
        .on(RoomEvent.LocalTrackUnpublished, sync)
        .on(RoomEvent.ParticipantDisconnected, sync)
        .on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant) => {
          try {
            const parsed = JSON.parse(new TextDecoder().decode(payload)) as { text?: string };
            if (!parsed.text) return;
            setChat((prev) => [
              ...prev,
              {
                id: `${Date.now()}-${Math.random()}`,
                sender: participant?.name || participant?.identity || 'Participant',
                text: parsed.text!,
                at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              },
            ]);
          } catch {
            // Ignore non-chat data packets
          }
        })
        .on(RoomEvent.Disconnected, () => {
          setConnectedRoom(null);
          setVideoTiles([]);
          setAudioTracks([]);
          setMicOn(false);
          setCamOn(false);
          setScreenOn(false);
        });

      await room.connect(json.data.wsUrl, json.data.token);
      setConnectedRoom(room);
      setActiveRoomTitle(json.data.roomTitle || code);
      setEnabledApps(json.data.enabledApps ?? []);
      rebuildTracks(room);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not join room');
    } finally {
      setConnecting(false);
    }
  };

  const toggleMic = async () => {
    if (!connectedRoom) return;
    const next = !micOn;
    await connectedRoom.localParticipant.setMicrophoneEnabled(next);
    setMicOn(next);
    rebuildTracks(connectedRoom);
  };

  const toggleCam = async () => {
    if (!connectedRoom) return;
    const next = !camOn;
    await connectedRoom.localParticipant.setCameraEnabled(next);
    setCamOn(next);
    rebuildTracks(connectedRoom);
  };

  const toggleScreen = async () => {
    if (!connectedRoom) return;
    const next = !screenOn;
    await connectedRoom.localParticipant.setScreenShareEnabled(next);
    setScreenOn(next);
    rebuildTracks(connectedRoom);
  };

  const sendChat = async (e: FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text || !connectedRoom) return;
    const data = new TextEncoder().encode(JSON.stringify({ text }));
    await connectedRoom.localParticipant.publishData(data, { reliable: true });
    setChat((prev) => [
      ...prev,
      {
        id: `${Date.now()}-self`,
        sender: displayName.trim() || 'You',
        text,
        at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
    setChatInput('');
  };

  const handleLeave = () => {
    connectedRoom?.disconnect();
    setConnectedRoom(null);
    setVideoTiles([]);
    setAudioTracks([]);
    setChat([]);
  };

  const openPortal = () => {
    const portalUrl = `${config.tenantUrl.replace(/\/$/, '')}/portal`;
    if (isTauri()) {
      void openUrl(portalUrl);
    } else {
      window.open(portalUrl, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        background: '#090b10',
        color: '#f1f5f9',
        fontFamily: 'inherit',
      }}
    >
      {/* Branded Native Window Titlebar — zero P2Sharer branding */}
      <header
        data-tauri-drag-region
        style={{
          height: 38,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 10px 0 14px',
          background: '#0d1018',
          borderBottom: '1px solid rgba(255,255,255,0.06)',
          userSelect: 'none',
          flexShrink: 0,
        }}
      >
        <div data-tauri-drag-region style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
          {branding.logoUrl ? (
            <img
              src={branding.logoUrl}
              alt={branding.brandName}
              width={20}
              height={20}
              style={{ borderRadius: 5, objectFit: 'contain' }}
              draggable={false}
            />
          ) : (
            <span
              style={{
                width: 20,
                height: 20,
                borderRadius: 5,
                background: branding.accentColor,
                display: 'inline-grid',
                placeItems: 'center',
                fontSize: 11,
                fontWeight: 800,
                color: '#fff',
              }}
            >
              {branding.brandName.slice(0, 1).toUpperCase()}
            </span>
          )}
          <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: '-0.01em' }}>
            {activeRoomTitle ? `${branding.brandName} — ${activeRoomTitle}` : branding.brandName}
          </span>
        </div>

        {nativeWindow && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            <button
              type="button"
              onClick={() => void nativeWindow.minimize()}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                width: 32,
                height: 28,
                borderRadius: 6,
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
              }}
              aria-label="Minimize"
            >
              <Minus size={14} />
            </button>
            <button
              type="button"
              onClick={() =>
                void nativeWindow.toggleMaximize().then(() => nativeWindow.isMaximized().then(setMaximized))
              }
              style={{
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                width: 32,
                height: 28,
                borderRadius: 6,
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
              }}
              aria-label="Maximize"
            >
              {maximized ? <Copy size={13} /> : <Square size={12} />}
            </button>
            <button
              type="button"
              onClick={() => void nativeWindow.close()}
              style={{
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                width: 32,
                height: 28,
                borderRadius: 6,
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
              }}
              aria-label="Close"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </header>

      {/* Main Content */}
      {!connectedRoom ? (
        <main
          style={{
            flex: 1,
            display: 'grid',
            placeItems: 'center',
            padding: 24,
            overflow: 'auto',
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 440,
              background: '#121622',
              borderRadius: 16,
              padding: 28,
              boxShadow: '0 20px 50px rgba(0,0,0,0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 18,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
              {branding.logoUrl ? (
                <img
                  src={branding.logoUrl}
                  alt={branding.brandName}
                  width={46}
                  height={46}
                  style={{ borderRadius: 12, objectFit: 'contain', background: '#1a2030', padding: 4 }}
                  draggable={false}
                />
              ) : (
                <div
                  style={{
                    width: 46,
                    height: 46,
                    borderRadius: 12,
                    background: branding.accentColor,
                    display: 'grid',
                    placeItems: 'center',
                    fontSize: 20,
                    fontWeight: 800,
                    color: '#fff',
                  }}
                >
                  {branding.brandName.slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <h1 style={{ margin: 0, fontSize: 20 }}>{branding.brandName}</h1>
                <p style={{ margin: '3px 0 0', fontSize: 13, color: '#94a3b8' }}>
                  {branding.welcomeMessage || 'Ambiente corporativo dedicado'}
                </p>
              </div>
            </div>

            {error && (
              <div
                style={{
                  background: 'rgba(239,68,68,0.14)',
                  color: '#fca5a5',
                  padding: '10px 12px',
                  borderRadius: 10,
                  fontSize: 13,
                }}
              >
                {error}
              </div>
            )}

            <form
              onSubmit={handleJoin}
              autoComplete="off"
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                <span style={{ color: '#cbd5e1' }}>Seu nome</span>
                <input
                  className="text-input"
                  autoComplete="off"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Ex.: Maria Silva"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                <span style={{ color: '#cbd5e1' }}>Código ou link da sala</span>
                <input
                  className="text-input"
                  autoComplete="off"
                  required
                  value={roomInput}
                  onChange={(e) => setRoomInput(e.target.value)}
                  placeholder="Ex.: reuniao-semanal ou link completo"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                <span style={{ color: '#cbd5e1', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Lock size={12} /> Senha da sala (opcional)
                </span>
                <input
                  type="password"
                  className="text-input"
                  autoComplete="off"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Se a sala exigir senha"
                />
              </label>

              <button
                type="submit"
                disabled={connecting}
                style={{
                  marginTop: 6,
                  padding: '11px 16px',
                  borderRadius: 10,
                  border: 'none',
                  background: branding.accentColor,
                  color: '#fff',
                  fontWeight: 700,
                  fontSize: 14,
                  cursor: connecting ? 'wait' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 8,
                }}
              >
                <LogIn size={16} />
                {connecting ? 'Conectando...' : 'Entrar na sala'}
              </button>
            </form>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                paddingTop: 10,
                borderTop: '1px solid rgba(255,255,255,0.06)',
                fontSize: 12,
                color: '#94a3b8',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <ShieldCheck size={14} style={{ color: '#34d399' }} /> Conexão corporativa segura
              </span>
              <button
                type="button"
                onClick={openPortal}
                style={{
                  background: 'transparent',
                  border: 'none',
                  color: branding.accentColor,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  fontSize: 12,
                  fontWeight: 600,
                }}
              >
                Portal <ExternalLink size={12} />
              </button>
            </div>
          </div>
        </main>
      ) : (
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 300px', minHeight: 0 }}>
          {/* Stage */}
          <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, padding: 14, gap: 12 }}>
            {audioTracks.map((a) => (
              <TrackAudio key={a.id} track={a.track} />
            ))}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
                gap: 12,
                overflow: 'auto',
              }}
            >
              {videoTiles.length === 0 ? (
                <div
                  style={{
                    display: 'grid',
                    placeItems: 'center',
                    background: '#111520',
                    borderRadius: 14,
                    color: '#94a3b8',
                    fontSize: 14,
                  }}
                >
                  Conectado em {activeRoomTitle}. Ative seu microfone, câmera ou compartilhamento de tela abaixo.
                </div>
              ) : (
                videoTiles.map((tile) => (
                  <div
                    key={tile.id}
                    style={{
                      position: 'relative',
                      background: '#0d1018',
                      borderRadius: 12,
                      overflow: 'hidden',
                      minHeight: 220,
                    }}
                  >
                    <TrackVideo track={tile.track} muted={tile.isLocal} />
                    <span
                      style={{
                        position: 'absolute',
                        left: 10,
                        bottom: 10,
                        background: 'rgba(0,0,0,0.65)',
                        padding: '4px 9px',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    >
                      {tile.name} {tile.isScreen ? '(Tela)' : ''}
                    </span>
                  </div>
                ))
              )}
            </div>

            {/* Bottom Controls */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: '10px 14px',
                background: '#121622',
                borderRadius: 12,
              }}
            >
              <button
                type="button"
                onClick={() => void toggleMic()}
                style={{
                  padding: '9px 14px',
                  borderRadius: 10,
                  border: 'none',
                  background: micOn ? branding.accentColor : '#1f2638',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                }}
              >
                {micOn ? <Mic size={16} /> : <MicOff size={16} />} {micOn ? 'Mic ativo' : 'Mic mudo'}
              </button>
              <button
                type="button"
                onClick={() => void toggleCam()}
                style={{
                  padding: '9px 14px',
                  borderRadius: 10,
                  border: 'none',
                  background: camOn ? branding.accentColor : '#1f2638',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                }}
              >
                {camOn ? <Video size={16} /> : <VideoOff size={16} />} Câmera
              </button>
              <button
                type="button"
                onClick={() => void toggleScreen()}
                style={{
                  padding: '9px 14px',
                  borderRadius: 10,
                  border: 'none',
                  background: screenOn ? branding.accentColor : '#1f2638',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                }}
              >
                <MonitorUp size={16} /> Tela
              </button>
              <button
                type="button"
                onClick={handleLeave}
                style={{
                  padding: '9px 14px',
                  borderRadius: 10,
                  border: 'none',
                  background: '#dc2626',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 13,
                  marginLeft: 'auto',
                }}
              >
                <PhoneOff size={16} /> Sair
              </button>
            </div>
          </div>

          {/* Right Chat & Room Info Sidebar */}
          <aside
            style={{
              display: 'flex',
              flexDirection: 'column',
              background: '#0e121c',
              borderLeft: '1px solid rgba(255,255,255,0.06)',
              minHeight: 0,
            }}
          >
            <div style={{ padding: '12px 14px', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
              <strong style={{ fontSize: 13 }}>Chat da Sala</strong>
              {enabledApps.length > 0 && (
                <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 4 }}>
                  Apps liberados: {enabledApps.join(', ')}
                </div>
              )}
            </div>
            <div style={{ flex: 1, overflow: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {chat.map((msg) => (
                <div key={msg.id} style={{ background: '#161b29', padding: '8px 10px', borderRadius: 9, fontSize: 13 }}>
                  <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 2 }}>
                    <strong style={{ color: '#e2e8f0' }}>{msg.sender}</strong> · {msg.at}
                  </div>
                  <div>{msg.text}</div>
                </div>
              ))}
            </div>
            <form
              onSubmit={sendChat}
              autoComplete="off"
              style={{ display: 'flex', gap: 6, padding: 10, borderTop: '1px solid rgba(255,255,255,0.06)' }}
            >
              <input
                className="text-input"
                autoComplete="off"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Enviar mensagem..."
                style={{ flex: 1 }}
              />
              <button
                type="submit"
                style={{
                  padding: '0 12px',
                  borderRadius: 8,
                  border: 'none',
                  background: branding.accentColor,
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'grid',
                  placeItems: 'center',
                }}
                aria-label="Send"
              >
                <Send size={15} />
              </button>
            </form>
          </aside>
        </div>
      )}
    </div>
  );
};
