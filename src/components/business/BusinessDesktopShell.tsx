import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from 'livekit-client';
import {
  Bell,
  CalendarClock,
  Check,
  CheckCheck,
  Copy,
  ExternalLink,
  Lock,
  LogIn,
  LogOut,
  Mic,
  MicOff,
  Minus,
  MonitorUp,
  PhoneOff,
  Plus,
  Radio,
  Send,
  Square,
  Users,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import React, { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  applyNativeBusinessBrand,
  BusinessDesktopClient,
  connectBusinessRealtime,
  getStoredDesktopToken,
  resolveBusinessBranding,
  type BusinessMeetingItem,
  type BusinessNotificationItem,
  type BusinessPendingInvite,
  type BusinessRoomItem,
  type BusinessUser,
  type BusinessWorkspaceConfig,
  type LivePresenceMap,
  type RealtimeStatus,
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
  const client = useMemo(
    () => new BusinessDesktopClient(config.apiBaseUrl, config.orgId),
    [config.apiBaseUrl, config.orgId],
  );

  const [maximized, setMaximized] = useState(false);
  const [branding, setBranding] = useState<ResolvedBusinessBranding>({
    orgId: config.orgId,
    orgSlug: config.orgSlug,
    brandName: config.brandName || config.orgSlug,
    accentColor: config.accentColor || '#5b6cf9',
    baseColor: null,
    logoUrl: config.logoUrl || null,
    welcomeMessage: null,
    themeMode: 'dark',
  });

  // Auth & Workspace State
  const [authChecking, setAuthChecking] = useState(true);
  const [user, setUser] = useState<BusinessUser | null>(null);
  const [loginMode, setLoginMode] = useState<'employee' | 'guest'>('employee');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);

  // Guest / Quick Join
  const [quickCode, setQuickCode] = useState('');
  const [guestName, setGuestName] = useState(() => localStorage.getItem('business_display_name') ?? '');
  const [roomPassword, setRoomPassword] = useState('');
  const [connectingRoom, setConnectingRoom] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live Portal Data (real-time synced via SSE)
  const [rooms, setRooms] = useState<BusinessRoomItem[]>([]);
  const [meetings, setMeetings] = useState<BusinessMeetingItem[]>([]);
  const [presence, setPresence] = useState<LivePresenceMap>({});
  const [notifications, setNotifications] = useState<BusinessNotificationItem[]>([]);
  const [pendingInvites, setPendingInvites] = useState<BusinessPendingInvite[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [notifOpen, setNotifOpen] = useState(false);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus>('offline');

  // Schedule Meeting Modal
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [mTitle, setMTitle] = useState('');
  const [mStart, setMStart] = useState('');
  const [mEnd, setMEnd] = useState('');
  const [mAttendees, setMAttendees] = useState('');
  const [mSaving, setMSaving] = useState(false);

  // Active LiveKit Room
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

  // Load tenant branding
  useEffect(() => {
    let active = true;
    void resolveBusinessBranding(config).then((resolved) => {
      if (!active) return;
      setBranding(resolved);
      if (resolved.orgId) client.setOrgId(resolved.orgId);
      void applyNativeBusinessBrand(resolved);
    });
    return () => {
      active = false;
    };
  }, [config, client]);

  const loadWorkspaceData = useCallback(async () => {
    try {
      const [rRes, mRes, pRes, nRes] = await Promise.all([
        client.listRooms().catch(() => ({ rooms: [] })),
        client.listMeetings().catch(() => ({ meetings: [] })),
        client.listLivePresence().catch(() => ({ presence: {} })),
        client.listNotifications().catch(() => ({ notifications: [], unreadCount: 0, pendingInvitations: [] })),
      ]);
      setRooms(rRes.rooms);
      setMeetings(mRes.meetings);
      setPresence(pRes.presence);
      setNotifications(nRes.notifications);
      setUnreadCount(nRes.unreadCount);
      setPendingInvites(nRes.pendingInvitations);
    } catch {
      // Handled gracefully
    }
  }, [client]);

  // Restore saved desktop session
  useEffect(() => {
    const token = getStoredDesktopToken();
    if (!token) {
      setAuthChecking(false);
      return;
    }
    void client
      .portalMe()
      .then((res) => {
        setUser(res.user);
        if (res.portal?.organization.id) {
          client.setOrgId(res.portal.organization.id);
        }
        return loadWorkspaceData();
      })
      .catch(() => {
        setUser(null);
      })
      .finally(() => setAuthChecking(false));
  }, [client, loadWorkspaceData]);

  // Real-time SSE stream with auto-reconnect
  useEffect(() => {
    if (!user) return;
    const token = getStoredDesktopToken();
    if (!token) return;
    return connectBusinessRealtime(
      config.apiBaseUrl,
      token,
      (eventType) => {
        if (eventType === 'room.presence') {
          void client
            .listLivePresence()
            .then((r) => setPresence(r.presence))
            .catch(() => {});
        } else {
          void loadWorkspaceData();
        }
      },
      setRealtimeStatus,
    );
  }, [user, config.apiBaseUrl, client, loadWorkspaceData]);

  useEffect(() => {
    return () => {
      connectedRoom?.disconnect();
    };
  }, [connectedRoom]);

  const rebuildTracks = (room: Room, localName: string) => {
    const videos: VideoTile[] = [];
    const audios: Array<{ id: string; track: MediaStreamTrack }> = [];

    for (const pub of room.localParticipant.videoTrackPublications.values()) {
      const t = pub.track?.mediaStreamTrack;
      if (t) {
        videos.push({
          id: `local-${pub.trackSid || pub.source}`,
          identity: room.localParticipant.identity,
          name: room.localParticipant.name || localName,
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

  const handleEmployeeLogin = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setAuthBusy(true);
    try {
      const res = await client.login(loginEmail.trim(), loginPassword);
      setUser(res.user);
      const me = await client.portalMe();
      if (me.portal?.organization.id) client.setOrgId(me.portal.organization.id);
      setLoginPassword('');
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao entrar');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    connectedRoom?.disconnect();
    setConnectedRoom(null);
    await client.logout();
    setUser(null);
    setRooms([]);
    setMeetings([]);
    setPresence({});
  };

  const joinByCode = async (rawCode: string, explicitName?: string, explicitPassword?: string) => {
    const code = extractRoomCode(rawCode);
    const participantName = (explicitName || user?.name || guestName).trim();
    if (!code || !participantName) {
      setError('Informe o código/link da sala e seu nome.');
      return;
    }
    if (!user) localStorage.setItem('business_display_name', participantName);
    setConnectingRoom(true);
    setError(null);
    try {
      const res = await client.joinRoomSession(branding.orgSlug, code, participantName, explicitPassword);
      const room = new Room({ adaptiveStream: true, dynacast: true });
      const sync = () => rebuildTracks(room, participantName);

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
                sender: participant?.name || participant?.identity || 'Participante',
                text: parsed.text!,
                at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
              },
            ]);
          } catch {
            // ignore
          }
        })
        .on(RoomEvent.Disconnected, () => {
          setConnectedRoom(null);
          setActiveRoomTitle('');
          setVideoTiles([]);
          setAudioTracks([]);
          setMicOn(false);
          setCamOn(false);
          setScreenOn(false);
        });

      await room.connect(res.session.endpointUrl, res.session.token);
      setConnectedRoom(room);
      setActiveRoomTitle(res.room.title || code);
      setEnabledApps(res.room.enabledApps ?? []);
      rebuildTracks(room, participantName);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível entrar na sala');
    } finally {
      setConnectingRoom(false);
    }
  };

  const handleScheduleMeeting = async (e: FormEvent) => {
    e.preventDefault();
    if (!mTitle.trim() || !mStart || !mEnd) return;
    setMSaving(true);
    setError(null);
    try {
      const attendeeEmails = mAttendees
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
      await client.scheduleMeeting({
        title: mTitle.trim(),
        startsAt: new Date(mStart).toISOString(),
        endsAt: new Date(mEnd).toISOString(),
        allowGuests: true,
        attendeeEmails,
      });
      setScheduleOpen(false);
      setMTitle('');
      setMStart('');
      setMEnd('');
      setMAttendees('');
      await loadWorkspaceData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao agendar reunião');
    } finally {
      setMSaving(false);
    }
  };

  const toggleMic = async () => {
    if (!connectedRoom) return;
    const next = !micOn;
    await connectedRoom.localParticipant.setMicrophoneEnabled(next);
    setMicOn(next);
    rebuildTracks(connectedRoom, user?.name || guestName || 'Você');
  };

  const toggleCam = async () => {
    if (!connectedRoom) return;
    const next = !camOn;
    await connectedRoom.localParticipant.setCameraEnabled(next);
    setCamOn(next);
    rebuildTracks(connectedRoom, user?.name || guestName || 'Você');
  };

  const toggleScreen = async () => {
    if (!connectedRoom) return;
    const next = !screenOn;
    await connectedRoom.localParticipant.setScreenShareEnabled(next);
    setScreenOn(next);
    rebuildTracks(connectedRoom, user?.name || guestName || 'Você');
  };

  const sendChat = async (e: FormEvent) => {
    e.preventDefault();
    const text = chatInput.trim();
    if (!text || !connectedRoom) return;
    await connectedRoom.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ text })), {
      reliable: true,
    });
    setChat((prev) => [
      ...prev,
      {
        id: `${Date.now()}-self`,
        sender: user?.name || guestName || 'Você',
        text,
        at: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      },
    ]);
    setChatInput('');
  };

  const openPortalWeb = () => {
    const portalUrl = `${config.tenantUrl.replace(/\/$/, '')}/portal`;
    if (isTauri()) void openUrl(portalUrl);
    else window.open(portalUrl, '_blank', 'noopener,noreferrer');
  };

  const baseBg = branding.baseColor ? 'var(--business-base-bg, #090b10)' : 'var(--bg-primary, #090b10)';
  const surfaceBg = branding.baseColor ? 'var(--business-surface-bg, #0f131c)' : 'var(--bg-secondary, #0f131c)';
  const cardBg = branding.baseColor ? 'var(--business-card-bg, #141926)' : 'var(--bg-tertiary, #141926)';

  const badgeCount = Math.max(unreadCount, pendingInvites.length);
  const nowMs = Date.now();
  const activeMeetings = meetings.filter((m) => m.status === 'scheduled');

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: '100vh',
        background: baseBg,
        color: '#f1f5f9',
      }}
    >
      {/* Native Frameless Titlebar — 100% Company Whitelabel */}
      <header
        data-tauri-drag-region
        style={{
          height: 40,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 10px 0 14px',
          background: surfaceBg,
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
              className="btn-icon"
              style={{
                width: 32,
                height: 28,
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
                borderRadius: 6,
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
              className="btn-icon"
              style={{
                width: 32,
                height: 28,
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
                borderRadius: 6,
              }}
              aria-label="Maximize"
            >
              {maximized ? <Copy size={13} /> : <Square size={12} />}
            </button>
            <button
              type="button"
              onClick={() => void nativeWindow.close()}
              className="btn-icon"
              style={{
                width: 32,
                height: 28,
                background: 'transparent',
                border: 'none',
                color: '#cbd5e1',
                cursor: 'pointer',
                display: 'grid',
                placeItems: 'center',
                borderRadius: 6,
              }}
              aria-label="Close"
            >
              <X size={14} />
            </button>
          </div>
        )}
      </header>

      {/* BODY */}
      {authChecking ? (
        <main style={{ flex: 1, display: 'grid', placeItems: 'center', color: '#94a3b8', fontSize: 14 }}>
          Conectando ao ambiente {branding.brandName}...
        </main>
      ) : connectedRoom ? (
        /* LIVE ROOM VIEW (100% LiveKit Server-Relayed) */
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1fr 300px', minHeight: 0 }}>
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
                    background: cardBg,
                    borderRadius: 14,
                    color: '#94a3b8',
                    fontSize: 14,
                  }}
                >
                  Conectado em {activeRoomTitle}. Ative microfone, câmera ou compartilhamento de tela abaixo.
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

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                padding: '10px 14px',
                background: cardBg,
                borderRadius: 12,
              }}
            >
              <button
                type="button"
                className="btn"
                onClick={() => void toggleMic()}
                style={{
                  background: micOn ? branding.accentColor : 'rgba(255,255,255,0.08)',
                  color: '#fff',
                  border: 'none',
                }}
              >
                {micOn ? <Mic size={16} /> : <MicOff size={16} />} {micOn ? 'Mic ativo' : 'Mic mudo'}
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void toggleCam()}
                style={{
                  background: camOn ? branding.accentColor : 'rgba(255,255,255,0.08)',
                  color: '#fff',
                  border: 'none',
                }}
              >
                {camOn ? <Video size={16} /> : <VideoOff size={16} />} Câmera
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void toggleScreen()}
                style={{
                  background: screenOn ? branding.accentColor : 'rgba(255,255,255,0.08)',
                  color: '#fff',
                  border: 'none',
                }}
              >
                <MonitorUp size={16} /> Tela
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  connectedRoom.disconnect();
                  setConnectedRoom(null);
                  setActiveRoomTitle('');
                  setChat([]);
                }}
                style={{ background: '#dc2626', color: '#fff', border: 'none', marginLeft: 'auto' }}
              >
                <PhoneOff size={16} /> Sair da Sala
              </button>
            </div>
          </div>

          <aside
            style={{
              display: 'flex',
              flexDirection: 'column',
              background: surfaceBg,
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
                <div key={msg.id} style={{ background: cardBg, padding: '8px 10px', borderRadius: 9, fontSize: 13 }}>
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
                className="btn"
                style={{ background: branding.accentColor, color: '#fff', border: 'none', padding: '0 12px' }}
                aria-label="Send"
              >
                <Send size={15} />
              </button>
            </form>
          </aside>
        </div>
      ) : !user ? (
        /* EMPLOYEE LOGIN SCREEN (P2Sharer-inspired native card) */
        <main style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 24, overflow: 'auto' }}>
          <div
            style={{
              width: '100%',
              maxWidth: 430,
              background: cardBg,
              borderRadius: 18,
              padding: 30,
              boxShadow: '0 22px 54px rgba(0,0,0,0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 18,
            }}
          >
            <div
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: 10 }}
            >
              {branding.logoUrl ? (
                <img
                  src={branding.logoUrl}
                  alt={branding.brandName}
                  width={54}
                  height={54}
                  style={{ borderRadius: 14, objectFit: 'contain', background: 'rgba(255,255,255,0.05)', padding: 6 }}
                  draggable={false}
                />
              ) : (
                <div
                  style={{
                    width: 54,
                    height: 54,
                    borderRadius: 14,
                    background: branding.accentColor,
                    display: 'grid',
                    placeItems: 'center',
                    fontSize: 22,
                    fontWeight: 800,
                    color: '#fff',
                  }}
                >
                  {branding.brandName.slice(0, 1).toUpperCase()}
                </div>
              )}
              <div>
                <h1 style={{ margin: 0, fontSize: 22 }}>{branding.brandName}</h1>
                <p style={{ margin: '4px 0 0', fontSize: 13, color: '#94a3b8' }}>
                  {branding.welcomeMessage || 'Entre com sua conta corporativa para ver salas e reuniões ao vivo'}
                </p>
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: '1fr 1fr',
                gap: 6,
                background: 'rgba(255,255,255,0.04)',
                padding: 4,
                borderRadius: 10,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setLoginMode('employee');
                  setError(null);
                }}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: 'none',
                  background: loginMode === 'employee' ? branding.accentColor : 'transparent',
                  color: loginMode === 'employee' ? '#fff' : '#94a3b8',
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                Conta da Equipe
              </button>
              <button
                type="button"
                onClick={() => {
                  setLoginMode('guest');
                  setError(null);
                }}
                style={{
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: 'none',
                  background: loginMode === 'guest' ? branding.accentColor : 'transparent',
                  color: loginMode === 'guest' ? '#fff' : '#94a3b8',
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                Entrar com Código
              </button>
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

            {loginMode === 'employee' ? (
              <form
                onSubmit={handleEmployeeLogin}
                autoComplete="off"
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                  <span style={{ color: '#cbd5e1' }}>E-mail corporativo</span>
                  <input
                    type="email"
                    className="text-input"
                    autoComplete="off"
                    required
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    placeholder="voce@empresa.com"
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                  <span style={{ color: '#cbd5e1' }}>Senha</span>
                  <input
                    type="password"
                    className="text-input"
                    autoComplete="off"
                    required
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder="••••••••"
                  />
                </label>
                <button
                  type="submit"
                  className="btn"
                  disabled={authBusy}
                  style={{
                    marginTop: 6,
                    background: branding.accentColor,
                    color: '#fff',
                    border: 'none',
                    justifyContent: 'center',
                    padding: '11px 16px',
                    fontWeight: 700,
                  }}
                >
                  <LogIn size={16} />
                  {authBusy ? 'Entrando...' : 'Entrar no Ambiente'}
                </button>
              </form>
            ) : (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void joinByCode(quickCode, guestName, roomPassword);
                }}
                autoComplete="off"
                style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
              >
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                  <span style={{ color: '#cbd5e1' }}>Seu nome</span>
                  <input
                    className="text-input"
                    autoComplete="off"
                    required
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    placeholder="Ex.: Maria Silva"
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                  <span style={{ color: '#cbd5e1' }}>Código ou link da sala</span>
                  <input
                    className="text-input"
                    autoComplete="off"
                    required
                    value={quickCode}
                    onChange={(e) => setQuickCode(e.target.value)}
                    placeholder="Ex.: reuniao-semanal"
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
                  <span style={{ color: '#cbd5e1' }}>Senha da sala (opcional)</span>
                  <input
                    type="password"
                    className="text-input"
                    autoComplete="off"
                    value={roomPassword}
                    onChange={(e) => setRoomPassword(e.target.value)}
                  />
                </label>
                <button
                  type="submit"
                  className="btn"
                  disabled={connectingRoom}
                  style={{
                    marginTop: 6,
                    background: branding.accentColor,
                    color: '#fff',
                    border: 'none',
                    justifyContent: 'center',
                    padding: '11px 16px',
                    fontWeight: 700,
                  }}
                >
                  <Video size={16} />
                  {connectingRoom ? 'Conectando...' : 'Entrar na Sala'}
                </button>
              </form>
            )}
          </div>
        </main>
      ) : (
        /* LOGGED-IN CORPORATE WORKSPACE HOME (Real-Time Rooms, Meetings & Notifications) */
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          {/* Top Workspace Action Bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '12px 20px',
              background: surfaceBg,
              borderBottom: '1px solid rgba(255,255,255,0.06)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div>
                <div style={{ fontSize: 15, fontWeight: 700 }}>Olá, {user.name}</div>
                <div style={{ fontSize: 12, color: '#94a3b8', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 99,
                      background: realtimeStatus === 'connected' ? '#10b981' : '#f59e0b',
                    }}
                  />
                  {realtimeStatus === 'connected' ? 'Tempo real ativo' : 'Reconectando...'}
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8, position: 'relative' }}>
              <button
                type="button"
                className="btn"
                onClick={() => setScheduleOpen(true)}
                style={{
                  background: branding.accentColor,
                  color: '#fff',
                  border: 'none',
                  padding: '8px 13px',
                  fontSize: 13,
                }}
              >
                <Plus size={15} /> Agendar Reunião
              </button>

              <button
                type="button"
                className="btn"
                onClick={openPortalWeb}
                style={{
                  background: 'rgba(255,255,255,0.06)',
                  color: '#e2e8f0',
                  border: 'none',
                  padding: '8px 12px',
                  fontSize: 13,
                }}
              >
                <ExternalLink size={14} /> Portal Web
              </button>

              {/* Notifications Bell */}
              <button
                type="button"
                onClick={() => setNotifOpen((v) => !v)}
                style={{
                  position: 'relative',
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  background: 'rgba(255,255,255,0.06)',
                  border: 'none',
                  color: '#e2e8f0',
                  cursor: 'pointer',
                  display: 'grid',
                  placeItems: 'center',
                }}
                aria-label="Notificações"
              >
                <Bell size={16} />
                {badgeCount > 0 && (
                  <span
                    style={{
                      position: 'absolute',
                      top: -3,
                      right: -3,
                      minWidth: 17,
                      height: 17,
                      borderRadius: 99,
                      background: '#ef4444',
                      color: '#fff',
                      fontSize: 10,
                      fontWeight: 700,
                      display: 'grid',
                      placeItems: 'center',
                      padding: '0 4px',
                    }}
                  >
                    {badgeCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => void handleLogout()}
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  background: 'rgba(255,255,255,0.06)',
                  border: 'none',
                  color: '#94a3b8',
                  cursor: 'pointer',
                  display: 'grid',
                  placeItems: 'center',
                }}
                aria-label="Sair"
              >
                <LogOut size={15} />
              </button>

              {notifOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 44,
                    right: 0,
                    width: 320,
                    maxHeight: 380,
                    overflow: 'auto',
                    background: cardBg,
                    borderRadius: 14,
                    boxShadow: '0 18px 46px rgba(0,0,0,0.55)',
                    padding: 12,
                    zIndex: 50,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 13 }}>Notificações</strong>
                    {unreadCount > 0 && (
                      <button
                        type="button"
                        onClick={() => void client.markAllNotificationsRead().then(loadWorkspaceData)}
                        style={{
                          background: 'transparent',
                          border: 'none',
                          color: branding.accentColor,
                          fontSize: 11,
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                      >
                        <CheckCheck size={13} /> Marcar lidas
                      </button>
                    )}
                  </div>
                  {pendingInvites.map((inv) => (
                    <div
                      key={inv.id}
                      style={{ background: 'rgba(255,255,255,0.04)', padding: 10, borderRadius: 10, fontSize: 12 }}
                    >
                      <div style={{ fontWeight: 600, marginBottom: 6 }}>
                        Convite para {inv.orgName} ({inv.role})
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button
                          type="button"
                          onClick={() => void client.acceptInvitation(inv.id).then(loadWorkspaceData)}
                          style={{
                            padding: '5px 10px',
                            borderRadius: 7,
                            border: 'none',
                            background: branding.accentColor,
                            color: '#fff',
                            fontSize: 11,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 4,
                          }}
                        >
                          <Check size={12} /> Aceitar
                        </button>
                        <button
                          type="button"
                          onClick={() => void client.declineInvitation(inv.id).then(loadWorkspaceData)}
                          style={{
                            padding: '5px 10px',
                            borderRadius: 7,
                            border: 'none',
                            background: 'rgba(255,255,255,0.08)',
                            color: '#cbd5e1',
                            fontSize: 11,
                            cursor: 'pointer',
                          }}
                        >
                          Recusar
                        </button>
                      </div>
                    </div>
                  ))}
                  {notifications.length === 0 && pendingInvites.length === 0 ? (
                    <div style={{ fontSize: 12, color: '#94a3b8', padding: '14px 4px', textAlign: 'center' }}>
                      Nenhuma notificação no momento.
                    </div>
                  ) : (
                    notifications.slice(0, 8).map((n) => (
                      <div
                        key={n.id}
                        style={{
                          background: n.readAt ? 'transparent' : 'rgba(91,108,249,0.1)',
                          padding: '8px 10px',
                          borderRadius: 9,
                          fontSize: 12,
                        }}
                      >
                        <div style={{ fontWeight: 600 }}>{n.title}</div>
                        <div style={{ color: '#94a3b8', marginTop: 2 }}>{n.body}</div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Scrollable Main Dashboard */}
          <main style={{ flex: 1, overflow: 'auto', padding: 22, display: 'flex', flexDirection: 'column', gap: 22 }}>
            {error && (
              <div
                style={{
                  background: 'rgba(239,68,68,0.14)',
                  color: '#fca5a5',
                  padding: '10px 14px',
                  borderRadius: 10,
                  fontSize: 13,
                }}
              >
                {error}
              </div>
            )}

            {/* Quick Join Bar */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void joinByCode(quickCode, user.name);
              }}
              autoComplete="off"
              style={{
                display: 'flex',
                gap: 10,
                background: cardBg,
                padding: 12,
                borderRadius: 14,
                alignItems: 'center',
              }}
            >
              <input
                className="text-input"
                autoComplete="off"
                value={quickCode}
                onChange={(e) => setQuickCode(e.target.value)}
                placeholder="Entrar rápido com código ou link de sala..."
                style={{ flex: 1 }}
              />
              <button
                type="submit"
                className="btn"
                disabled={connectingRoom || !quickCode.trim()}
                style={{ background: branding.accentColor, color: '#fff', border: 'none', padding: '9px 16px' }}
              >
                <Video size={15} /> {connectingRoom ? 'Entrando...' : 'Entrar'}
              </button>
            </form>

            {/* Persistent Rooms (Real-time Live Presence) */}
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: 16, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Radio size={16} style={{ color: '#10b981' }} /> Salas da Empresa ({rooms.length})
                </h2>
              </div>
              {rooms.length === 0 ? (
                <div style={{ background: cardBg, borderRadius: 14, padding: 22, color: '#94a3b8', fontSize: 13 }}>
                  Nenhuma sala criada ainda. Crie salas persistentes pelo Portal Web ou agende uma reunião acima.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 14 }}>
                  {rooms.map((r) => {
                    const activePeople = presence[r.id] ?? [];
                    const isLive = activePeople.length > 0;
                    return (
                      <article
                        key={r.id}
                        style={{
                          background: cardBg,
                          borderRadius: 14,
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 10,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <strong style={{ fontSize: 15 }}>{r.title}</strong>
                          {isLive ? (
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 700,
                                color: '#34d399',
                                background: 'rgba(16,185,129,0.14)',
                                padding: '3px 8px',
                                borderRadius: 99,
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <Users size={11} /> {activePeople.length} ao vivo
                            </span>
                          ) : (
                            <span style={{ fontSize: 11, color: '#64748b' }}>Livre</span>
                          )}
                        </div>

                        {isLive && (
                          <div style={{ fontSize: 12, color: '#cbd5e1' }}>
                            Na sala: {activePeople.map((p) => p.name).join(', ')}
                          </div>
                        )}

                        <div style={{ display: 'flex', gap: 6, fontSize: 11, color: '#94a3b8' }}>
                          {r.hasPassword && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                              <Lock size={11} /> Senha
                            </span>
                          )}
                          <span>{r.type === 'persistent' ? 'Sala Persistente' : 'Temporária'}</span>
                        </div>

                        <button
                          type="button"
                          className="btn"
                          disabled={connectingRoom}
                          onClick={() => void joinByCode(r.slug, user.name)}
                          style={{
                            marginTop: 'auto',
                            background: isLive ? '#10b981' : branding.accentColor,
                            color: '#fff',
                            border: 'none',
                            justifyContent: 'center',
                            padding: '8px 12px',
                            fontSize: 13,
                            fontWeight: 600,
                          }}
                        >
                          <Video size={14} /> {isLive ? 'Entrar Agora' : 'Abrir Sala'}
                        </button>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Scheduled & In-Progress Meetings */}
            <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <h2 style={{ margin: 0, fontSize: 16, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <CalendarClock size={16} style={{ color: branding.accentColor }} /> Reuniões Agendadas (
                {activeMeetings.length})
              </h2>
              {activeMeetings.length === 0 ? (
                <div style={{ background: cardBg, borderRadius: 14, padding: 22, color: '#94a3b8', fontSize: 13 }}>
                  Nenhuma reunião agendada no momento.
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 14 }}>
                  {activeMeetings.map((m) => {
                    const sMs = new Date(m.startsAt).getTime();
                    const eMs = new Date(m.endsAt).getTime();
                    const ongoing = nowMs >= sMs && nowMs <= eMs;
                    return (
                      <article
                        key={m.id}
                        style={{
                          background: cardBg,
                          borderRadius: 14,
                          padding: 16,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <strong style={{ fontSize: 15 }}>{m.title}</strong>
                          {ongoing && (
                            <span
                              style={{
                                fontSize: 11,
                                fontWeight: 700,
                                color: '#34d399',
                                background: 'rgba(16,185,129,0.14)',
                                padding: '3px 8px',
                                borderRadius: 99,
                              }}
                            >
                              Em andamento
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: '#94a3b8' }}>
                          {new Date(m.startsAt).toLocaleString()} —{' '}
                          {new Date(m.endsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </div>
                        <button
                          type="button"
                          className="btn"
                          disabled={connectingRoom}
                          onClick={() => void joinByCode(m.joinCode, user.name)}
                          style={{
                            marginTop: 'auto',
                            background: ongoing ? '#10b981' : 'rgba(255,255,255,0.08)',
                            color: '#fff',
                            border: 'none',
                            justifyContent: 'center',
                            padding: '8px 12px',
                            fontSize: 13,
                          }}
                        >
                          <Video size={14} /> Entrar na Reunião
                        </button>
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          </main>

          {/* Schedule Meeting Inline Modal */}
          {scheduleOpen && (
            <div
              style={{
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,0.6)',
                display: 'grid',
                placeItems: 'center',
                zIndex: 100,
                padding: 18,
              }}
              onClick={() => setScheduleOpen(false)}
            >
              <div
                style={{
                  width: '100%',
                  maxWidth: 420,
                  background: cardBg,
                  borderRadius: 16,
                  padding: 24,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 14,
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 16 }}>Agendar Reunião</strong>
                  <button
                    type="button"
                    onClick={() => setScheduleOpen(false)}
                    style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer' }}
                  >
                    <X size={16} />
                  </button>
                </div>
                <form
                  onSubmit={handleScheduleMeeting}
                  autoComplete="off"
                  style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
                >
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13 }}>
                    <span>Título</span>
                    <input
                      className="text-input"
                      required
                      value={mTitle}
                      onChange={(e) => setMTitle(e.target.value)}
                      placeholder="Ex.: Alinhamento Semanal"
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13 }}>
                    <span>Início</span>
                    <input
                      type="datetime-local"
                      className="text-input"
                      required
                      value={mStart}
                      onChange={(e) => setMStart(e.target.value)}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13 }}>
                    <span>Término</span>
                    <input
                      type="datetime-local"
                      className="text-input"
                      required
                      value={mEnd}
                      onChange={(e) => setMEnd(e.target.value)}
                    />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 13 }}>
                    <span>E-mails convidados (opcional, separados por vírgula)</span>
                    <input
                      className="text-input"
                      value={mAttendees}
                      onChange={(e) => setMAttendees(e.target.value)}
                      placeholder="cliente@empresa.com"
                    />
                  </label>
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setScheduleOpen(false)}
                      style={{ background: 'rgba(255,255,255,0.06)', color: '#e2e8f0', border: 'none' }}
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      className="btn"
                      disabled={mSaving}
                      style={{ background: branding.accentColor, color: '#fff', border: 'none' }}
                    >
                      {mSaving ? 'Agendando...' : 'Agendar'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
