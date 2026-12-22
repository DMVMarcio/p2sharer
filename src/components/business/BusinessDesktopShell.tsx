import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Room, RoomEvent, Track, type RemoteParticipant, type RemoteTrack } from 'livekit-client';
import {
  Bell,
  CalendarClock,
  CalendarPlus,
  Check,
  CheckCheck,
  Copy,
  ExternalLink,
  GripVertical,
  LockKeyhole,
  LogIn,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Minus,
  MonitorUp,
  Moon,
  PhoneOff,
  Plus,
  Send,
  Square,
  Sun,
  Trash2,
  Users,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { roomBannerHue } from '../../core/room/room_banner_image';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useLocale } from '../../hooks/useLocale';
import { useModal } from '../../hooks/useModal';
import { useSortableGrid } from '../../hooks/ui/useSortableGrid';
import { showToast } from '../../hooks/useToast';
import {
  applyNativeBusinessBrand,
  BusinessDesktopClient,
  connectBusinessRealtime,
  getStoredDesktopToken,
  resolveBusinessBranding,
  setStoredDesktopToken,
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
import { ActivityParticipants } from '../common/ActivityParticipants';
import { AppIcon } from '../common/AppIcon';
import { ToastContainer } from '../common/feedback/ToastContainer';
import { useContextMenu } from '../common/overlays/ContextMenu';
import { ModalDialog } from '../common/overlays/ModalDialog';
import { Tooltip } from '../common/overlays/Tooltip';
import { TooltipButton } from '../common/overlays/TooltipButton';
import { ProfileAvatar } from '../common/profile/ProfileAvatar';
import { SavedRoomsSearch } from '../home/SavedRoomsSearch';
import './BusinessDesktopShell.css';

const SettingsModal = lazy(() =>
  import('../modals/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);

interface ChatMessage {
  id: string;
  sender: string;
  text: string;
  timestamp: number;
  self: boolean;
}

interface ActiveSession {
  roomTitle: string;
  roomCode: string;
  joinUrl: string;
  hasPassword?: boolean;
  endpointUrl: string;
  token: string;
  participantName: string;
}

const PARTICIPANT_COLORS = ['#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899', '#10b981', '#f59e0b', '#f43f5e', '#14b8a6'];

function colorForIdentity(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return PARTICIPANT_COLORS[Math.abs(hash) % PARTICIPANT_COLORS.length];
}

function formatDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatMeetingTime(startsAt: string, endsAt: string): string {
  const s = new Date(startsAt);
  const e = new Date(endsAt);
  if (Number.isNaN(s.getTime())) return startsAt;
  const datePart = s.toLocaleDateString(undefined, { day: '2-digit', month: 'short' });
  const startTime = s.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const endTime = Number.isNaN(e.getTime())
    ? ''
    : e.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return endTime ? `${datePart} • ${startTime} – ${endTime}` : `${datePart} • ${startTime}`;
}

export const BusinessDesktopShell: React.FC<{ config: BusinessWorkspaceConfig }> = ({ config }) => {
  useLocale();
  const openContextMenu = useContextMenu();
  const { openModal, activeModal } = useModal();
  const { themeMode, setAccentColor, setThemeMode } = useAppTheme();
  const nativeWindow = useMemo(() => (isTauri() ? getCurrentWindow() : null), []);

  const [branding, setBranding] = useState<ResolvedBusinessBranding>({
    orgId: config.orgId,
    orgSlug: config.orgSlug,
    brandName: config.brandName || config.orgSlug,
    accentColor: config.accentColor || '#3b82f6',
    baseColor: null,
    logoUrl: config.logoUrl || null,
    welcomeMessage: null,
    themeMode: 'dark',
  });
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);
  const [homeScrolled, setHomeScrolled] = useState(false);

  // Auth & workspace data
  const [authBooting, setAuthBooting] = useState(true);
  const [user, setUser] = useState<BusinessUser | null>(null);
  const [portalRole, setPortalRole] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string | undefined>(config.orgId);
  const [authMode, setAuthMode] = useState<'login' | 'guest'>('login');

  // Login / guest forms
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [guestName, setGuestName] = useState('');
  const [guestCode, setGuestCode] = useState('');
  const [guestPassword, setGuestPassword] = useState('');
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Workspace collections & realtime presence
  const [rooms, setRooms] = useState<BusinessRoomItem[]>([]);
  const [meetings, setMeetings] = useState<BusinessMeetingItem[]>([]);
  const [presence, setPresence] = useState<LivePresenceMap>({});
  const [notifications, setNotifications] = useState<BusinessNotificationItem[]>([]);
  const [pendingInvites, setPendingInvites] = useState<BusinessPendingInvite[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeStatus>('offline');
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [roomSearch, setRoomSearch] = useState('');
  const [savedRoomOrder, setSavedRoomOrder] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(`p2sb_room_order_${config.orgSlug}`);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  });

  // Create / Delete Room modals
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [newRoomTitle, setNewRoomTitle] = useState('');
  const [newRoomPass, setNewRoomPass] = useState('');
  const [newRoomGuests, setNewRoomGuests] = useState(true);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [deletingRoom, setDeletingRoom] = useState<BusinessRoomItem | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);

  // Modals
  const [notifOpen, setNotifOpen] = useState(false);
  const [joinCodeOpen, setJoinCodeOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [manualCodePass, setManualCodePass] = useState('');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [schedTitle, setSchedTitle] = useState('');
  const [schedStart, setSchedStart] = useState(() => formatDateTimeInput(new Date(Date.now() + 15 * 60_000)));
  const [schedEnd, setSchedEnd] = useState(() => formatDateTimeInput(new Date(Date.now() + 75 * 60_000)));
  const [schedGuests, setSchedGuests] = useState(true);
  const [schedEmails, setSchedEmails] = useState('');
  const [schedSubmitting, setSchedSubmitting] = useState(false);

  const [passwordPromptRoom, setPasswordPromptRoom] = useState<{
    code: string;
    title: string;
    joinUrl: string;
  } | null>(null);
  const [roomPasswordInput, setRoomPasswordInput] = useState('');
  const [joiningRoomCode, setJoiningRoomCode] = useState<string | null>(null);

  // Active LiveKit room
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);

  const client = useMemo(
    () => new BusinessDesktopClient(config.apiBaseUrl, orgId || branding.orgId),
    [config.apiBaseUrl, orgId, branding.orgId],
  );

  // Window state sync (matches official WindowTitlebar)
  useEffect(() => {
    if (!nativeWindow) return;
    let disposed = false;
    const listeners: Array<() => void> = [];
    const refresh = async () => {
      try {
        const [isMax, isFoc] = await Promise.all([nativeWindow.isMaximized(), nativeWindow.isFocused()]);
        if (!disposed) {
          setMaximized(isMax);
          setFocused(isFoc);
        }
      } catch {
        // Ignore
      }
    };
    void nativeWindow.onResized(() => void refresh()).then((u) => (disposed ? u() : listeners.push(u)));
    void nativeWindow.onFocusChanged(() => void refresh()).then((u) => (disposed ? u() : listeners.push(u)));
    void refresh();
    return () => {
      disposed = true;
      listeners.forEach((u) => u());
    };
  }, [nativeWindow]);

  // Resolve branding and apply through official P2Sharer theme engine (primary accent only)
  const refreshBranding = useCallback(async () => {
    const resolved = await resolveBusinessBranding(config);
    setBranding(resolved);
    if (resolved.orgId) setOrgId(resolved.orgId);
    if (resolved.accentColor) setAccentColor(resolved.accentColor);
    if (!localStorage.getItem('p2sharer_theme_mode')) {
      setThemeMode(resolved.themeMode);
    }
    void applyNativeBusinessBrand(resolved);
  }, [config, setAccentColor, setThemeMode]);

  useEffect(() => {
    void refreshBranding();
  }, [refreshBranding]);

  useEffect(() => {
    const title = activeSession ? `${branding.brandName} - ${activeSession.roomTitle}` : branding.brandName;
    document.title = title;
    if (nativeWindow) {
      void nativeWindow.setTitle(title).catch(() => {});
    }
  }, [branding.brandName, activeSession, nativeWindow]);

  // Bootstrap saved session
  useEffect(() => {
    let active = true;
    const token = getStoredDesktopToken();
    if (!token) {
      setAuthBooting(false);
      return;
    }
    const bootClient = new BusinessDesktopClient(config.apiBaseUrl, config.orgId);
    void bootClient
      .portalMe()
      .then((res) => {
        if (!active) return;
        setUser(res.user);
        setPortalRole(res.portal?.role ?? null);
        if (res.portal?.organization.id) setOrgId(res.portal.organization.id);
      })
      .catch(() => {
        if (!active) return;
        setStoredDesktopToken(null);
        setUser(null);
      })
      .finally(() => {
        if (active) setAuthBooting(false);
      });
    return () => {
      active = false;
    };
  }, [config.apiBaseUrl, config.orgId]);

  const loadWorkspaceData = useCallback(
    async (silent = false) => {
      if (!user) return;
      if (!silent) setLoadingWorkspace(true);
      try {
        const [roomsRes, meetingsRes, presenceRes, notifRes] = await Promise.all([
          client.listRooms().catch(() => ({ rooms: [] as BusinessRoomItem[] })),
          client.listMeetings().catch(() => ({ meetings: [] as BusinessMeetingItem[] })),
          client.listLivePresence().catch(() => ({ presence: {} as LivePresenceMap })),
          client.listNotifications().catch(() => ({
            notifications: [] as BusinessNotificationItem[],
            unreadCount: 0,
            pendingInvitations: [] as BusinessPendingInvite[],
          })),
        ]);
        setRooms(roomsRes.rooms);
        setMeetings(meetingsRes.meetings);
        setPresence(presenceRes.presence);
        setNotifications(notifRes.notifications);
        setUnreadCount(notifRes.unreadCount);
        setPendingInvites(notifRes.pendingInvitations);
      } finally {
        if (!silent) setLoadingWorkspace(false);
      }
    },
    [client, user],
  );

  const refreshPresenceOnly = useCallback(async () => {
    if (!user) return;
    try {
      const res = await client.listLivePresence();
      setPresence(res.presence);
    } catch {
      // Keep last known presence
    }
  }, [client, user]);

  useEffect(() => {
    if (!user) return;
    void loadWorkspaceData(false);
  }, [user, loadWorkspaceData]);

  // Real-time SSE with exponential backoff auto-reconnect
  useEffect(() => {
    if (!user) {
      setRealtimeStatus('offline');
      return;
    }
    const token = getStoredDesktopToken();
    if (!token) return;

    const disconnect = connectBusinessRealtime(
      config.apiBaseUrl,
      token,
      (evType) => {
        if (evType === 'branding.updated') {
          void refreshBranding();
        } else if (evType === 'room.presence') {
          void refreshPresenceOnly();
        } else {
          void loadWorkspaceData(true);
        }
      },
      (status) => {
        setRealtimeStatus(status);
        if (status === 'connected') {
          void loadWorkspaceData(true);
        }
      },
    );

    return disconnect;
  }, [user, config.apiBaseUrl, loadWorkspaceData, refreshPresenceOnly]);

  const handleLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !password) return;
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      const res = await client.login(email.trim(), password);
      const meClient = new BusinessDesktopClient(config.apiBaseUrl, orgId || branding.orgId);
      const me = await meClient.portalMe().catch(() => null);
      setUser(me?.user ?? res.user);
      setPortalRole(me?.portal?.role ?? null);
      if (me?.portal?.organization.id) setOrgId(me.portal.organization.id);
      setPassword('');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Falha ao autenticar');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleGuestJoinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const cleanCode = guestCode.trim();
    const cleanName = guestName.trim();
    if (!cleanCode || !cleanName) return;
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      const res = await client.joinRoomSession(config.orgSlug, cleanCode, cleanName, guestPassword || undefined);
      setActiveSession({
        roomTitle: res.room.title,
        roomCode: cleanCode,
        joinUrl: `${config.tenantUrl.replace(/\/$/, '')}/join/${encodeURIComponent(cleanCode)}`,
        endpointUrl: res.session.endpointUrl,
        token: res.session.token,
        participantName: cleanName,
      });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Não foi possível entrar na sala');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    await client.logout();
    setUser(null);
    setPortalRole(null);
    setRooms([]);
    setMeetings([]);
    setPresence({});
    setNotifications([]);
    setPendingInvites([]);
    setUnreadCount(0);
    setActiveSession(null);
  };

  const handleEnterRoom = async (
    code: string,
    title: string,
    joinUrl: string,
    hasPassword?: boolean,
    explicitPassword?: string,
  ) => {
    if (!user) return;
    setJoiningRoomCode(code);
    try {
      const res = await client.joinRoomSession(config.orgSlug, code, user.name, explicitPassword);
      setPasswordPromptRoom(null);
      setRoomPasswordInput('');
      setJoinCodeOpen(false);
      setManualCode('');
      setManualCodePass('');
      setActiveSession({
        roomTitle: res.room.title || title,
        roomCode: code,
        joinUrl,
        hasPassword,
        endpointUrl: res.session.endpointUrl,
        token: res.session.token,
        participantName: user.name,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao entrar na sala';
      if (msg.toLowerCase().includes('password') && !explicitPassword) {
        setPasswordPromptRoom({ code, title, joinUrl });
      } else {
        showToast(msg, 4500, 'error');
      }
    } finally {
      setJoiningRoomCode(null);
    }
  };

  const handleScheduleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!schedTitle.trim()) return;
    setSchedSubmitting(true);
    try {
      const attendeeEmails = schedEmails
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter((s) => s.includes('@'));
      await client.scheduleMeeting({
        title: schedTitle.trim(),
        startsAt: new Date(schedStart).toISOString(),
        endsAt: new Date(schedEnd).toISOString(),
        allowGuests: schedGuests,
        attendeeEmails: attendeeEmails.length > 0 ? attendeeEmails : undefined,
      });
      setSchedTitle('');
      setSchedEmails('');
      setScheduleOpen(false);
      showToast('Reunião agendada com sucesso', 3500, 'success');
      void loadWorkspaceData(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Falha ao agendar reunião', 4500, 'error');
    } finally {
      setSchedSubmitting(false);
    }
  };

  const handleCreateRoomSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!newRoomTitle.trim()) return;
    setCreatingRoom(true);
    try {
      await client.createRoom({
        title: newRoomTitle.trim(),
        allowGuests: newRoomGuests,
        password: newRoomPass.trim() || undefined,
      });
      setNewRoomTitle('');
      setNewRoomPass('');
      setNewRoomGuests(true);
      setCreateRoomOpen(false);
      showToast('Sala criada com sucesso', 3200, 'success');
      void loadWorkspaceData(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Falha ao criar sala', 4500, 'error');
    } finally {
      setCreatingRoom(false);
    }
  };

  const handleConfirmDeleteRoom = async () => {
    if (!deletingRoom) return;
    setDeletingBusy(true);
    try {
      await client.deleteRoom(deletingRoom.id);
      setDeletingRoom(null);
      showToast('Sala excluída', 3000, 'success');
      void loadWorkspaceData(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Sem permissão para excluir esta sala', 4500, 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  const handleCopyLink = (url: string) => {
    void navigator.clipboard.writeText(url);
    showToast('Link copiado para a área de transferência', 2800, 'success');
  };

  const openWebPortal = () => {
    const portalUrl = `${config.tenantUrl.replace(/\/$/, '')}/portal`;
    if (isTauri()) {
      void openUrl(portalUrl).catch(() => window.open(portalUrl, '_blank'));
    } else {
      window.open(portalUrl, '_blank');
    }
  };

  const toggleTheme = () => {
    setThemeMode(themeMode === 'light' ? 'dark' : 'light');
  };

  const runWindowAction = (action: 'minimize' | 'toggleMaximize' | 'close') => {
    if (!nativeWindow) return;
    void nativeWindow[action]().catch(() => {});
  };

  const canDeleteRooms = portalRole === 'owner' || portalRole === 'admin';

  const orderedRooms = useMemo(() => {
    if (savedRoomOrder.length === 0) return rooms;
    const byId = new Map(rooms.map((r) => [r.id, r]));
    const result: BusinessRoomItem[] = [];
    for (const id of savedRoomOrder) {
      const found = byId.get(id);
      if (found) {
        result.push(found);
        byId.delete(id);
      }
    }
    for (const remaining of byId.values()) result.push(remaining);
    return result;
  }, [rooms, savedRoomOrder]);

  const sortable = useSortableGrid(
    orderedRooms.map((r) => r.id),
    (ids) => {
      setSavedRoomOrder(ids);
      try {
        localStorage.setItem(`p2sb_room_order_${config.orgSlug}`, JSON.stringify(ids));
      } catch {
        // Ignore storage errors
      }
      return true;
    },
  );

  const displayRooms = useMemo(() => {
    const list = sortable.order
      .map((id) => orderedRooms.find((r) => r.id === id))
      .filter((r): r is BusinessRoomItem => Boolean(r));
    list.push(...orderedRooms.filter((r) => !sortable.order.includes(r.id)));
    return list;
  }, [orderedRooms, sortable.order]);

  const isFilteringRooms = roomSearch.trim().length > 0;
  const filteredRooms = useMemo(() => {
    const q = roomSearch.trim().toLowerCase();
    if (!q) return displayRooms;
    return displayRooms.filter((r) => r.title.toLowerCase().includes(q) || r.slug.toLowerCase().includes(q));
  }, [displayRooms, roomSearch]);

  const activeMeetings = useMemo(
    () =>
      meetings
        .filter((m) => m.status !== 'canceled' && m.status !== 'ended')
        .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime()),
    [meetings],
  );

  const totalNotifBadge = unreadCount + pendingInvites.length;
  const realtimeLabel =
    realtimeStatus === 'connected'
      ? 'Tempo real ativo'
      : realtimeStatus === 'reconnecting'
        ? 'Reconectando...'
        : 'Offline';

  return (
    <>
      {/* Official P2Sharer WindowTitlebar chrome with company branding */}
      {nativeWindow && (
        <div
          className={`window-titlebar ${focused ? '' : 'is-inactive'}`}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void invoke('show_window_menu').catch(() => {});
          }}
        >
          <div
            className="window-titlebar-drag"
            data-tauri-drag-region
            onDoubleClick={() => runWindowAction('toggleMaximize')}
          >
            {branding.logoUrl ? (
              <img
                src={branding.logoUrl}
                alt=""
                className="business-titlebar-logo"
                draggable={false}
                onDoubleClick={() => runWindowAction('toggleMaximize')}
              />
            ) : (
              <span className="business-titlebar-badge" aria-hidden="true">
                {branding.brandName.slice(0, 1).toUpperCase()}
              </span>
            )}
            <span
              className="window-titlebar-title"
              data-tauri-drag-region
              onDoubleClick={() => runWindowAction('toggleMaximize')}
            >
              {activeSession ? `${branding.brandName} - ${activeSession.roomTitle}` : branding.brandName}
            </span>
          </div>

          <div className="window-caption-controls" role="group" aria-label="Controles da janela">
            <Tooltip content="Minimizar">
              <button
                type="button"
                className="btn window-caption-button"
                aria-label="Minimizar"
                onClick={() => runWindowAction('minimize')}
              >
                <Minus size={12} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={maximized ? 'Restaurar' : 'Maximizar'}>
              <button
                type="button"
                className="btn window-caption-button"
                aria-label={maximized ? 'Restaurar' : 'Maximizar'}
                onClick={() => runWindowAction('toggleMaximize')}
              >
                {maximized ? <Copy size={11} aria-hidden="true" /> : <Square size={11} aria-hidden="true" />}
              </button>
            </Tooltip>
            <Tooltip content="Fechar">
              <button
                type="button"
                className="btn window-caption-button window-caption-close"
                aria-label="Fechar"
                onClick={() => runWindowAction('close')}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {/* Official P2Sharer App Workspace */}
      <div className={`app-workspace${activeSession ? '' : ' is-home'}`}>
        {/* Official AppHeader */}
        <header
          className={`app-header${activeSession ? ' is-in-room' : homeScrolled ? ' is-home-scrolled' : ''}`}
          data-tauri-drag-region
        >
          <div className="header-room-info">
            {activeSession && (
              <div className="header-room-name">
                <strong>{activeSession.roomTitle}</strong>
                {activeSession.hasPassword && <LockKeyhole size={14} className="room-lock-icon" aria-hidden="true" />}
                <TooltipButton
                  tooltip="Copiar link de convite"
                  aria-label="Copiar link de convite"
                  className="btn btn-secondary btn-sm header-room-action"
                  onClick={() => handleCopyLink(activeSession.joinUrl)}
                >
                  <AppIcon name="copy" size={14} />
                  <span>Convidar</span>
                </TooltipButton>
              </div>
            )}
          </div>

          <div className="header-user-info">
            {user && (
              <TooltipButton
                tooltip="Notificações"
                aria-label="Notificações"
                className="btn-icon-header is-home-ghost business-notif-trigger"
                onClick={() => setNotifOpen(true)}
              >
                <Bell size={18} />
                {totalNotifBadge > 0 && <span className="business-notif-badge">{totalNotifBadge}</span>}
              </TooltipButton>
            )}

            {user && (
              <TooltipButton
                tooltip={user.email}
                aria-label="Menu da conta"
                className="user-pill is-home-avatar"
                onClick={(event) =>
                  openContextMenu(
                    event,
                    [
                      {
                        id: 'portal',
                        label: 'Abrir Portal Web',
                        icon: <ExternalLink size={15} />,
                        onSelect: openWebPortal,
                      },
                      {
                        id: 'theme',
                        label: themeMode === 'light' ? 'Tema escuro' : 'Tema claro',
                        icon: themeMode === 'light' ? <Moon size={15} /> : <Sun size={15} />,
                        onSelect: toggleTheme,
                      },
                      {
                        id: 'logout',
                        label: 'Sair da conta',
                        icon: <LogOut size={15} />,
                        danger: true,
                        onSelect: () => void handleLogout(),
                      },
                    ],
                    { toggle: true, placement: 'bottom-end' },
                  )
                }
              >
                <ProfileAvatar
                  peerId={user.id}
                  name={user.name}
                  imageUrl={user.avatarUrl || undefined}
                  color={branding.accentColor}
                  className="header-profile-avatar"
                />
                <span id="current-username-display">{user.name}</span>
              </TooltipButton>
            )}

            <TooltipButton
              tooltip="Configurações"
              aria-label="Configurações"
              className="btn-icon-header is-home-ghost"
              id="btn-open-settings"
              onClick={() => openModal('settings')}
            >
              <AppIcon name="settings" size={19} />
            </TooltipButton>
          </div>
        </header>

        {/* Main Content Area */}
        <main className="app-main" id="app-main">
          {activeSession ? (
            <BusinessLiveKitRoom
              session={activeSession}
              accentColor={branding.accentColor}
              onLeave={() => {
                setActiveSession(null);
                void refreshPresenceOnly();
              }}
            />
          ) : authBooting ? (
            <div className="business-auth-view">
              <span className="loading-spinner" aria-label="Carregando workspace" />
            </div>
          ) : !user ? (
            /* Official P2Sharer-styled Login Screen */
            <div className="business-auth-view">
              <div className="modal-card business-auth-card">
                <div className="modal-body">
                  <div className="business-auth-brand">
                    {branding.logoUrl ? (
                      <img src={branding.logoUrl} alt="" className="business-auth-logo" draggable={false} />
                    ) : (
                      <span className="business-auth-logo-fallback" aria-hidden="true">
                        {branding.brandName.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <div>
                      <h1>{branding.brandName}</h1>
                      <p>{branding.welcomeMessage || 'Entre com sua conta corporativa para acessar suas salas.'}</p>
                    </div>
                  </div>

                  <div className="business-auth-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authMode === 'login'}
                      className={`business-auth-tab${authMode === 'login' ? ' is-active' : ''}`}
                      onClick={() => {
                        setAuthMode('login');
                        setAuthError(null);
                      }}
                    >
                      <LogIn size={14} />
                      <span>Conta corporativa</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={authMode === 'guest'}
                      className={`business-auth-tab${authMode === 'guest' ? ' is-active' : ''}`}
                      onClick={() => {
                        setAuthMode('guest');
                        setAuthError(null);
                      }}
                    >
                      <Users size={14} />
                      <span>Convidado</span>
                    </button>
                  </div>

                  {authError && <div className="business-inline-error">{authError}</div>}

                  {authMode === 'login' ? (
                    <form onSubmit={handleLoginSubmit} autoComplete="off" className="business-form-stack">
                      <div className="form-group">
                        <label htmlFor="biz-login-email">E-mail corporativo</label>
                        <input
                          id="biz-login-email"
                          type="email"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder="voce@empresa.com"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-login-pass">Senha</label>
                        <input
                          id="biz-login-pass"
                          type="password"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder="Sua senha"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                        />
                      </div>
                      <button type="submit" className="btn btn-primary" disabled={authSubmitting}>
                        <LogIn size={16} />
                        <span>{authSubmitting ? 'Entrando...' : 'Entrar no Workspace'}</span>
                      </button>
                    </form>
                  ) : (
                    <form onSubmit={handleGuestJoinSubmit} autoComplete="off" className="business-form-stack">
                      <div className="form-group">
                        <label htmlFor="biz-guest-name">Seu nome</label>
                        <input
                          id="biz-guest-name"
                          type="text"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder="Como você aparecerá na sala"
                          value={guestName}
                          onChange={(e) => setGuestName(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-guest-code">Código da sala ou reunião</label>
                        <input
                          id="biz-guest-code"
                          type="text"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder="Ex.: daily-standup ou ABC123"
                          value={guestCode}
                          onChange={(e) => setGuestCode(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-guest-pass">Senha da sala (opcional)</label>
                        <input
                          id="biz-guest-pass"
                          type="password"
                          autoComplete="off"
                          className="text-input"
                          placeholder="Se a sala exigir senha"
                          value={guestPassword}
                          onChange={(e) => setGuestPassword(e.target.value)}
                        />
                      </div>
                      <button type="submit" className="btn btn-primary" disabled={authSubmitting}>
                        <AppIcon name="sign-in" size={16} />
                        <span>{authSubmitting ? 'Conectando...' : 'Entrar na sala'}</span>
                      </button>
                    </form>
                  )}
                </div>
              </div>
            </div>
          ) : (
            /* Official P2Sharer HomeView + SavedRoomsSection layout */
            <section
              className="view active"
              id="view-home"
              onScroll={(event) => setHomeScrolled(event.currentTarget.scrollTop > 8)}
            >
              {branding.logoUrl && (
                <img
                  src={branding.logoUrl}
                  alt=""
                  className="business-home-watermark"
                  aria-hidden="true"
                  draggable={false}
                />
              )}

              <div className="hero-container home-dashboard">
                <header className="home-greeting">
                  <h1 className="home-greeting-title">Olá, {user.name}</h1>
                  <p className="home-greeting-version">
                    {branding.brandName} • {realtimeLabel}
                  </p>
                </header>

                <div className="home-actions">
                  <button
                    type="button"
                    className="btn btn-primary home-action-pill"
                    onClick={() => setCreateRoomOpen(true)}
                  >
                    <Plus size={17} />
                    <span>Nova sala</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline home-action-pill"
                    onClick={() => setScheduleOpen(true)}
                  >
                    <CalendarPlus size={17} />
                    <span>Agendar reunião</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline home-action-pill"
                    onClick={() => setJoinCodeOpen(true)}
                  >
                    <AppIcon name="sign-in" size={17} />
                    <span>Entrar por código</span>
                  </button>
                  <TooltipButton
                    tooltip="Abrir Portal Web"
                    aria-label="Abrir Portal Web"
                    className="home-circle-icon-btn"
                    onClick={openWebPortal}
                  >
                    <ExternalLink size={15} />
                  </TooltipButton>
                </div>

                {/* Persistent Rooms Section (official SavedRoomsSection markup) */}
                <section className="saved-rooms-section" aria-labelledby="biz-rooms-title">
                  <div className="saved-rooms-heading">
                    <div className="saved-rooms-title-group">
                      <h2 id="biz-rooms-title">Salas persistentes</h2>
                      <SavedRoomsSearch query={roomSearch} onQueryChange={setRoomSearch} />
                    </div>
                  </div>

                  {loadingWorkspace && rooms.length === 0 ? (
                    <div className="saved-rooms-empty">
                      <span className="loading-spinner" aria-label="Carregando salas" />
                    </div>
                  ) : filteredRooms.length === 0 ? (
                    <div className="saved-rooms-empty is-entering">
                      <strong>{roomSearch.trim() ? 'Nenhuma sala encontrada' : 'Nenhuma sala criada ainda'}</strong>
                      <p>
                        {roomSearch.trim()
                          ? 'Tente buscar por outro nome ou código.'
                          : 'Crie salas persistentes pelo portal web ou agende uma reunião agora.'}
                      </p>
                    </div>
                  ) : (
                    <div
                      className={`saved-rooms-grid ${sortable.draggingId ? 'is-sorting' : ''}`}
                      ref={sortable.gridRef}
                    >
                      {filteredRooms.map((room, index) => {
                        const hue = roomBannerHue(room.id);
                        const activeParticipants = presence[room.id] || [];
                        const joinUrl =
                          room.joinUrl ||
                          `${config.tenantUrl.replace(/\/$/, '')}/join/${encodeURIComponent(room.slug)}`;
                        const isJoining = joiningRoomCode === room.slug;

                        return (
                          <article
                            key={room.id}
                            className={`saved-room-card ${sortable.draggingId === room.id ? 'is-dragging' : ''}`}
                            data-sortable-id={room.id}
                            ref={sortable.cardRef(room.id)}
                            style={
                              {
                                '--room-banner-hue': String(hue),
                                '--enter-index': Math.min(index, 8),
                              } as React.CSSProperties
                            }
                            onContextMenu={(event) =>
                              openContextMenu(event, [
                                {
                                  id: 'enter',
                                  label: 'Entrar na sala',
                                  icon: <AppIcon name="sign-in" size={15} />,
                                  onSelect: () =>
                                    void handleEnterRoom(room.slug, room.title, joinUrl, room.hasPassword),
                                },
                                {
                                  id: 'copy',
                                  label: 'Copiar link de convite',
                                  icon: <AppIcon name="copy" size={15} />,
                                  onSelect: () => handleCopyLink(joinUrl),
                                },
                                ...(canDeleteRooms
                                  ? [
                                      {
                                        id: 'delete',
                                        label: 'Excluir sala',
                                        icon: <Trash2 size={15} />,
                                        danger: true,
                                        onSelect: () => setDeletingRoom(room),
                                      },
                                    ]
                                  : []),
                              ])
                            }
                          >
                            <div className="saved-room-banner room-banner-art">
                              <div className="saved-room-banner-overlay" aria-hidden="true" />
                              <div className="saved-room-banner-controls">
                                <button
                                  type="button"
                                  className="btn saved-room-drag-handle"
                                  aria-label={`Reordenar ${room.title}`}
                                  disabled={orderedRooms.length < 2 || isFilteringRooms}
                                  {...sortable.handleProps(room.id)}
                                >
                                  <GripVertical size={15} />
                                </button>
                                {canDeleteRooms && (
                                  <TooltipButton
                                    className="btn saved-room-remove"
                                    onClick={() => setDeletingRoom(room)}
                                    tooltip={`Excluir ${room.title}`}
                                    aria-label={`Excluir ${room.title}`}
                                  >
                                    <Trash2 size={14} aria-hidden="true" />
                                  </TooltipButton>
                                )}
                              </div>
                              {activeParticipants.length > 0 && (
                                <ActivityParticipants
                                  className="saved-room-participants"
                                  maxVisible={4}
                                  ariaLabel={`${activeParticipants.length} participantes ao vivo`}
                                  people={activeParticipants.map((p) => ({
                                    id: p.identity,
                                    name: p.name,
                                    color: colorForIdentity(p.identity || p.name),
                                  }))}
                                />
                              )}
                            </div>

                            <div className="saved-room-body">
                              <div className="saved-room-details">
                                <strong>{room.title}</strong>
                                <span className="saved-room-role">
                                  {activeParticipants.length > 0
                                    ? activeParticipants.map((p) => p.name).join(', ')
                                    : room.allowGuests
                                      ? 'Aberta a convidados'
                                      : 'Somente equipe'}
                                </span>
                                <div className="saved-room-code-row">
                                  <span className="saved-room-id">{`#${room.slug}`}</span>
                                  {room.hasPassword && <LockKeyhole size={11} aria-label="Protegida por senha" />}
                                </div>
                              </div>

                              <div className="saved-room-actions">
                                <button
                                  type="button"
                                  className="btn btn-outline saved-room-enter"
                                  disabled={isJoining}
                                  onClick={() => void handleEnterRoom(room.slug, room.title, joinUrl, room.hasPassword)}
                                >
                                  <AppIcon name="sign-in" size={15} />
                                  <span>{isJoining ? 'Entrando...' : 'Entrar'}</span>
                                </button>
                                <TooltipButton
                                  className="btn saved-room-icon-button"
                                  tooltip="Copiar link de convite"
                                  aria-label={`Copiar link de ${room.title}`}
                                  onClick={() => handleCopyLink(joinUrl)}
                                >
                                  <AppIcon name="copy" size={15} />
                                </TooltipButton>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* Scheduled & Ongoing Meetings Section */}
                <section className="saved-rooms-section" aria-labelledby="biz-meetings-title">
                  <div className="saved-rooms-heading">
                    <div className="saved-rooms-title-group">
                      <h2 id="biz-meetings-title">Reuniões agendadas</h2>
                    </div>
                  </div>

                  {activeMeetings.length === 0 ? (
                    <div className="saved-rooms-empty is-entering">
                      <strong>Nenhuma reunião agendada</strong>
                      <p>Use o botão "Agendar reunião" acima para criar um encontro com sua equipe ou clientes.</p>
                    </div>
                  ) : (
                    <div className="saved-rooms-grid">
                      {activeMeetings.map((m, index) => {
                        const hue = roomBannerHue(m.id);
                        const activeParticipants = presence[m.roomId] || [];
                        const now = Date.now();
                        const isLive =
                          m.status === 'live' ||
                          activeParticipants.length > 0 ||
                          (new Date(m.startsAt).getTime() <= now && new Date(m.endsAt).getTime() >= now);
                        const joinUrl =
                          m.joinUrl || `${config.tenantUrl.replace(/\/$/, '')}/join/${encodeURIComponent(m.joinCode)}`;
                        const isJoining = joiningRoomCode === m.joinCode;

                        return (
                          <article
                            key={m.id}
                            className="saved-room-card"
                            style={
                              {
                                '--room-banner-hue': String(hue),
                                '--enter-index': Math.min(index, 8),
                              } as React.CSSProperties
                            }
                          >
                            <div className="saved-room-banner room-banner-art">
                              <div className="saved-room-banner-overlay" aria-hidden="true" />
                              {isLive && (
                                <span className="business-room-live-pill">
                                  <span className="business-status-dot is-online" />
                                  <span>
                                    {activeParticipants.length > 0
                                      ? `${activeParticipants.length} ao vivo`
                                      : 'Em andamento'}
                                  </span>
                                </span>
                              )}
                              {activeParticipants.length > 0 && (
                                <ActivityParticipants
                                  className="saved-room-participants"
                                  maxVisible={4}
                                  ariaLabel={`${activeParticipants.length} participantes ao vivo`}
                                  people={activeParticipants.map((p) => ({
                                    id: p.identity,
                                    name: p.name,
                                    color: colorForIdentity(p.identity || p.name),
                                  }))}
                                />
                              )}
                            </div>

                            <div className="saved-room-body">
                              <div className="saved-room-details">
                                <strong>{m.title}</strong>
                                <span className="business-meeting-meta">
                                  <CalendarClock size={12} />
                                  <span>{formatMeetingTime(m.startsAt, m.endsAt)}</span>
                                </span>
                                <div className="saved-room-code-row">
                                  <span className="saved-room-id">{`#${m.joinCode}`}</span>
                                </div>
                              </div>

                              <div className="saved-room-actions">
                                <button
                                  type="button"
                                  className="btn btn-outline saved-room-enter"
                                  disabled={isJoining}
                                  onClick={() => void handleEnterRoom(m.joinCode, m.title, joinUrl)}
                                >
                                  <AppIcon name="sign-in" size={15} />
                                  <span>{isJoining ? 'Entrando...' : 'Entrar'}</span>
                                </button>
                                <TooltipButton
                                  className="btn saved-room-icon-button"
                                  tooltip="Copiar link da reunião"
                                  aria-label={`Copiar link de ${m.title}`}
                                  onClick={() => handleCopyLink(joinUrl)}
                                >
                                  <AppIcon name="copy" size={15} />
                                </TooltipButton>
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </section>
              </div>
            </section>
          )}
        </main>
      </div>

      {/* Canonical ModalDialog: Schedule Meeting */}
      {scheduleOpen && (
        <ModalDialog
          title="Agendar reunião"
          subtitle="Crie um encontro e envie convites automaticamente."
          icon={<CalendarPlus size={18} />}
          busy={schedSubmitting}
          onClose={() => setScheduleOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={schedSubmitting}>
                Cancelar
              </button>
              <button
                type="submit"
                form="biz-schedule-form"
                className="btn btn-primary"
                disabled={schedSubmitting || !schedTitle.trim()}
              >
                {schedSubmitting ? 'Agendando...' : 'Agendar reunião'}
              </button>
            </>
          )}
        >
          <form
            id="biz-schedule-form"
            onSubmit={handleScheduleSubmit}
            autoComplete="off"
            className="business-form-stack"
          >
            <div className="form-group">
              <label htmlFor="biz-sched-title">Título da reunião</label>
              <input
                id="biz-sched-title"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder="Ex.: Alinhamento semanal"
                value={schedTitle}
                onChange={(e) => setSchedTitle(e.target.value)}
              />
            </div>
            <div className="business-form-grid-2">
              <div className="form-group">
                <label htmlFor="biz-sched-start">Início</label>
                <input
                  id="biz-sched-start"
                  type="datetime-local"
                  required
                  className="text-input"
                  value={schedStart}
                  onChange={(e) => setSchedStart(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label htmlFor="biz-sched-end">Término</label>
                <input
                  id="biz-sched-end"
                  type="datetime-local"
                  required
                  className="text-input"
                  value={schedEnd}
                  onChange={(e) => setSchedEnd(e.target.value)}
                />
              </div>
            </div>
            <div className="form-group">
              <label htmlFor="biz-sched-emails">Convidados por e-mail (opcional)</label>
              <input
                id="biz-sched-emails"
                type="text"
                autoComplete="off"
                className="text-input"
                placeholder="cliente@empresa.com, colega@empresa.com"
                value={schedEmails}
                onChange={(e) => setSchedEmails(e.target.value)}
              />
            </div>
            <label className="business-switch-row">
              <span>Permitir entrada de convidados externos</span>
              <span className="modern-switch">
                <input type="checkbox" checked={schedGuests} onChange={(e) => setSchedGuests(e.target.checked)} />
                <span className="switch-slider" />
              </span>
            </label>
          </form>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Join by Code */}
      {joinCodeOpen && (
        <ModalDialog
          title="Entrar por código"
          subtitle="Informe o código da sala ou da reunião agendada."
          icon={<AppIcon name="sign-in" size={18} />}
          busy={Boolean(joiningRoomCode)}
          onClose={() => setJoinCodeOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                Cancelar
              </button>
              <button
                type="submit"
                form="biz-join-code-form"
                className="btn btn-primary"
                disabled={!manualCode.trim() || Boolean(joiningRoomCode)}
              >
                {joiningRoomCode ? 'Entrando...' : 'Entrar'}
              </button>
            </>
          )}
        >
          <form
            id="biz-join-code-form"
            autoComplete="off"
            className="business-form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = manualCode.trim();
              if (!clean) return;
              const url = `${config.tenantUrl.replace(/\/$/, '')}/join/${encodeURIComponent(clean)}`;
              void handleEnterRoom(clean, clean, url, Boolean(manualCodePass), manualCodePass || undefined);
            }}
          >
            <div className="form-group">
              <label htmlFor="biz-manual-code">Código</label>
              <input
                id="biz-manual-code"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder="Ex.: daily-standup ou ABC123"
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="biz-manual-pass">Senha (opcional)</label>
              <input
                id="biz-manual-pass"
                type="password"
                autoComplete="off"
                className="text-input"
                placeholder="Se a sala exigir senha"
                value={manualCodePass}
                onChange={(e) => setManualCodePass(e.target.value)}
              />
            </div>
          </form>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Room Password Prompt */}
      {passwordPromptRoom && (
        <ModalDialog
          title={`Senha para ${passwordPromptRoom.title}`}
          icon={<LockKeyhole size={18} />}
          busy={Boolean(joiningRoomCode)}
          onClose={() => {
            setPasswordPromptRoom(null);
            setRoomPasswordInput('');
          }}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                Cancelar
              </button>
              <button
                type="submit"
                form="biz-room-pass-form"
                className="btn btn-primary"
                disabled={!roomPasswordInput || Boolean(joiningRoomCode)}
              >
                Entrar
              </button>
            </>
          )}
        >
          <form
            id="biz-room-pass-form"
            autoComplete="off"
            className="business-form-stack"
            onSubmit={(e) => {
              e.preventDefault();
              void handleEnterRoom(
                passwordPromptRoom.code,
                passwordPromptRoom.title,
                passwordPromptRoom.joinUrl,
                true,
                roomPasswordInput,
              );
            }}
          >
            <div className="form-group">
              <label htmlFor="biz-room-pass-input">Senha da sala</label>
              <input
                id="biz-room-pass-input"
                type="password"
                required
                autoComplete="off"
                className="text-input"
                placeholder="Digite a senha"
                value={roomPasswordInput}
                onChange={(e) => setRoomPasswordInput(e.target.value)}
              />
            </div>
          </form>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Notifications & Invites */}
      {notifOpen && (
        <ModalDialog
          title="Notificações"
          icon={<Bell size={18} />}
          className="modal-lg"
          onClose={() => setNotifOpen(false)}
          footer={(close) => (
            <>
              {unreadCount > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    void client.markAllNotificationsRead().then(() => loadWorkspaceData(true));
                  }}
                >
                  <CheckCheck size={15} />
                  <span>Marcar todas como lidas</span>
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={close}>
                Fechar
              </button>
            </>
          )}
        >
          <div className="business-notif-list">
            {pendingInvites.map((inv) => (
              <div key={inv.id} className="business-notif-item is-unread">
                <div className="business-notif-item-header">
                  <strong>Convite para {inv.orgName}</strong>
                </div>
                <p>Você foi convidado para participar desta organização com o cargo {inv.role}.</p>
                <div className="business-notif-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      void client.acceptInvitation(inv.id).then(() => {
                        showToast(`Convite aceito para ${inv.orgName}`, 3500, 'success');
                        void loadWorkspaceData(true);
                      });
                    }}
                  >
                    <Check size={14} />
                    <span>Aceitar</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      void client.declineInvitation(inv.id).then(() => void loadWorkspaceData(true));
                    }}
                  >
                    Recusar
                  </button>
                </div>
              </div>
            ))}

            {notifications.length === 0 && pendingInvites.length === 0 ? (
              <div className="saved-rooms-empty">
                <strong>Tudo em dia</strong>
                <p>Você não tem novas notificações no momento.</p>
              </div>
            ) : (
              notifications.map((n) => (
                <div key={n.id} className={`business-notif-item${n.readAt ? '' : ' is-unread'}`}>
                  <div className="business-notif-item-header">
                    <strong>{n.title}</strong>
                    <time>
                      {new Date(n.createdAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  </div>
                  <p>{n.body}</p>
                </div>
              ))
            )}
          </div>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Create Persistent Room */}
      {createRoomOpen && (
        <ModalDialog
          title="Nova sala persistente"
          subtitle="Crie uma sala permanente para sua equipe."
          icon={<Plus size={18} />}
          busy={creatingRoom}
          onClose={() => setCreateRoomOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={creatingRoom}>
                Cancelar
              </button>
              <button
                type="submit"
                form="biz-create-room-form"
                className="btn btn-primary"
                disabled={creatingRoom || !newRoomTitle.trim()}
              >
                {creatingRoom ? 'Criando...' : 'Criar sala'}
              </button>
            </>
          )}
        >
          <form
            id="biz-create-room-form"
            onSubmit={handleCreateRoomSubmit}
            autoComplete="off"
            className="business-form-stack"
          >
            <div className="form-group">
              <label htmlFor="biz-new-room-title">Nome da sala</label>
              <input
                id="biz-new-room-title"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder="Ex.: Daily Engenharia"
                value={newRoomTitle}
                onChange={(e) => setNewRoomTitle(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="biz-new-room-pass">Senha (opcional)</label>
              <input
                id="biz-new-room-pass"
                type="password"
                autoComplete="off"
                className="text-input"
                placeholder="Deixe vazio para sala sem senha"
                value={newRoomPass}
                onChange={(e) => setNewRoomPass(e.target.value)}
              />
            </div>
            <label className="business-switch-row">
              <span>Permitir convidados externos</span>
              <span className="modern-switch">
                <input type="checkbox" checked={newRoomGuests} onChange={(e) => setNewRoomGuests(e.target.checked)} />
                <span className="switch-slider" />
              </span>
            </label>
          </form>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Delete Room Confirmation */}
      {deletingRoom && (
        <ModalDialog
          title="Excluir sala"
          icon={<Trash2 size={18} />}
          busy={deletingBusy}
          onClose={() => setDeletingRoom(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={deletingBusy}>
                Cancelar
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={deletingBusy}
                onClick={() => void handleConfirmDeleteRoom()}
              >
                {deletingBusy ? 'Excluindo...' : 'Excluir sala'}
              </button>
            </>
          )}
        >
          <p>
            Tem certeza que deseja excluir a sala <strong>{deletingRoom.title}</strong>? Essa ação não pode ser
            desfeita.
          </p>
        </ModalDialog>
      )}

      {/* Official P2Sharer SettingsModal (hide P2P network tab in Business mode) */}
      <Suspense fallback={null}>{activeModal === 'settings' && <SettingsModal businessMode />}</Suspense>

      <ToastContainer />
    </>
  );
};

/* ==========================================================================
   LIVEKIT ROOM VIEW (Official P2Sharer RoomDock + Floating Chat Sidebar)
   ========================================================================== */

const BusinessLiveKitRoom: React.FC<{
  session: ActiveSession;
  accentColor: string;
  onLeave: () => void;
}> = ({ session, accentColor, onLeave }) => {
  const roomRef = useRef<Room | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);

  const [connecting, setConnecting] = useState(true);
  const [micOn, setMicOn] = useState(false);
  const [camOn, setCamOn] = useState(false);
  const [screenOn, setScreenOn] = useState(false);
  const [remoteTracks, setRemoteTracks] = useState<
    Array<{ key: string; participant: RemoteParticipant; track: RemoteTrack }>
  >([]);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');

  useEffect(() => {
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    let disposed = false;

    const syncParticipants = () => {
      if (disposed) return;
      setRemoteParticipants(Array.from(room.remoteParticipants.values()));
    };

    const syncTracks = () => {
      if (disposed) return;
      const list: Array<{ key: string; participant: RemoteParticipant; track: RemoteTrack }> = [];
      for (const participant of room.remoteParticipants.values()) {
        for (const pub of participant.trackPublications.values()) {
          if (pub.isSubscribed && pub.track && pub.track.kind === Track.Kind.Video) {
            list.push({ key: `${participant.sid}:${pub.trackSid}`, participant, track: pub.track });
          }
        }
      }
      setRemoteTracks(list);
    };

    room.on(RoomEvent.ParticipantConnected, syncParticipants);
    room.on(RoomEvent.ParticipantDisconnected, () => {
      syncParticipants();
      syncTracks();
    });
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) {
        const el = track.attach();
        el.style.display = 'none';
        document.body.appendChild(el);
      }
      syncTracks();
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      track.detach().forEach((el) => el.remove());
      syncTracks();
    });
    room.on(RoomEvent.DataReceived, (payload, participant) => {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(payload)) as { type?: string; text?: string };
        if (parsed.type === 'chat' && parsed.text) {
          setChatMessages((prev) => [
            ...prev,
            {
              id: `${Date.now()}-${Math.random()}`,
              sender: participant?.name || participant?.identity || 'Participante',
              text: parsed.text!,
              timestamp: Date.now(),
              self: false,
            },
          ]);
        }
      } catch {
        // Ignore non-chat payloads
      }
    });

    void room
      .connect(session.endpointUrl, session.token)
      .then(() => {
        if (disposed) return;
        setConnecting(false);
        syncParticipants();
        syncTracks();
      })
      .catch((err) => {
        if (disposed) return;
        showToast(err instanceof Error ? err.message : 'Falha ao conectar à sala', 4500, 'error');
        onLeave();
      });

    return () => {
      disposed = true;
      void room.disconnect();
      roomRef.current = null;
    };
  }, [session.endpointUrl, session.token, onLeave]);

  const toggleMic = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      const next = !micOn;
      await room.localParticipant.setMicrophoneEnabled(next);
      setMicOn(next);
    } catch {
      showToast('Não foi possível acessar o microfone', 3500, 'error');
    }
  };

  const toggleCam = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      const next = !camOn;
      await room.localParticipant.setCameraEnabled(next);
      setCamOn(next);
      const camPub = room.localParticipant.getTrackPublication(Track.Source.Camera);
      if (next && camPub?.videoTrack && localVideoRef.current) {
        camPub.videoTrack.attach(localVideoRef.current);
      }
    } catch {
      showToast('Não foi possível acessar a câmera', 3500, 'error');
    }
  };

  const toggleScreen = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      const next = !screenOn;
      await room.localParticipant.setScreenShareEnabled(next);
      setScreenOn(next);
    } catch {
      // Cancelled by user
    }
  };

  const sendChat = async (e: FormEvent) => {
    e.preventDefault();
    const room = roomRef.current;
    const text = chatInput.trim();
    if (!room || !text) return;
    const encoded = new TextEncoder().encode(JSON.stringify({ type: 'chat', text }));
    await room.localParticipant.publishData(encoded, { reliable: true });
    setChatMessages((prev) => [
      ...prev,
      { id: `${Date.now()}`, sender: session.participantName, text, timestamp: Date.now(), self: true },
    ]);
    setChatInput('');
  };

  const remoteWithoutVideo = remoteParticipants.filter((p) => !remoteTracks.some((t) => t.participant.sid === p.sid));

  return (
    <div className="room-layout">
      <div className="stream-area">
        {connecting ? (
          <div className="business-auth-view">
            <span className="loading-spinner" aria-label="Conectando à sala" />
          </div>
        ) : (
          <div className="business-room-stage">
            {/* Local tile */}
            <div className="business-video-tile">
              {camOn ? (
                <video ref={localVideoRef} autoPlay playsInline muted />
              ) : (
                <ProfileAvatar
                  peerId="local"
                  name={session.participantName}
                  color={accentColor}
                  className="business-tile-avatar"
                />
              )}
              <span className="business-tile-hud">
                <span>{session.participantName} (Você)</span>
                {!micOn && <MicOff size={13} />}
              </span>
            </div>

            {/* Remote video tracks */}
            {remoteTracks.map(({ key, participant, track }) => (
              <RemoteVideoTile key={key} participant={participant} track={track} />
            ))}

            {/* Remote audio-only participants */}
            {remoteWithoutVideo.map((p) => (
              <div key={p.sid} className="business-video-tile">
                <ProfileAvatar
                  peerId={p.sid}
                  name={p.name || p.identity}
                  color={colorForIdentity(p.identity || p.sid)}
                  className="business-tile-avatar"
                />
                <span className="business-tile-hud">
                  <span>{p.name || p.identity}</span>
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Official P2Sharer RoomDock */}
        <div className="room-dock-shell is-sending">
          <div className="room-dock" role="toolbar" aria-label="Controles da sala">
            <div className="room-dock-section">
              <Tooltip content={micOn ? 'Silenciar microfone' : 'Ativar microfone'}>
                <button
                  type="button"
                  className={`room-dock-btn${micOn ? ' is-active' : ' is-muted'}`}
                  aria-label={micOn ? 'Silenciar microfone' : 'Ativar microfone'}
                  onClick={() => void toggleMic()}
                >
                  {micOn ? <Mic size={18} /> : <MicOff size={18} />}
                </button>
              </Tooltip>
            </div>

            <div className="room-dock-section">
              <Tooltip content={camOn ? 'Desligar câmera' : 'Ligar câmera'}>
                <button
                  type="button"
                  className={`room-dock-btn${camOn ? ' is-active' : ''}`}
                  aria-label={camOn ? 'Desligar câmera' : 'Ligar câmera'}
                  onClick={() => void toggleCam()}
                >
                  {camOn ? <Video size={18} /> : <VideoOff size={18} />}
                </button>
              </Tooltip>
              <Tooltip content={screenOn ? 'Parar compartilhamento' : 'Compartilhar tela'}>
                <button
                  type="button"
                  className={`room-dock-btn${screenOn ? ' is-active' : ''}`}
                  aria-label={screenOn ? 'Parar compartilhamento' : 'Compartilhar tela'}
                  onClick={() => void toggleScreen()}
                >
                  <MonitorUp size={18} />
                </button>
              </Tooltip>
            </div>

            <div className="room-dock-section">
              <Tooltip content="Sair da sala">
                <button type="button" className="room-dock-btn is-leave" aria-label="Sair da sala" onClick={onLeave}>
                  <PhoneOff size={18} />
                </button>
              </Tooltip>
            </div>
          </div>
        </div>

        {/* Official P2Sharer Floating Chat FAB */}
        <div className="room-chat-fab-wrap">
          <Tooltip content={chatOpen ? 'Fechar chat' : 'Abrir chat'}>
            <button
              type="button"
              className="room-chat-fab"
              aria-label={chatOpen ? 'Fechar chat' : 'Abrir chat'}
              onClick={() => setChatOpen((v) => !v)}
            >
              <MessageSquare size={20} />
            </button>
          </Tooltip>
        </div>

        {/* Official P2Sharer Floating Chat Sidebar */}
        <aside className={`room-sidebar is-floating${chatOpen ? '' : ' collapsed'}`} aria-label="Chat da sala">
          <div className="floating-chat-header">
            <span className="floating-chat-title-btn active">Chat</span>
            <div className="floating-chat-actions">
              <TooltipButton
                tooltip="Fechar chat"
                aria-label="Fechar chat"
                className="btn-icon-header"
                onClick={() => setChatOpen(false)}
              >
                <X size={16} />
              </TooltipButton>
            </div>
          </div>

          <div className="business-chat-messages">
            {chatMessages.length === 0 ? (
              <div className="saved-rooms-empty">
                <p>Nenhuma mensagem ainda.</p>
              </div>
            ) : (
              chatMessages.map((msg) => (
                <div key={msg.id} className={`business-chat-row${msg.self ? ' is-self' : ''}`}>
                  <div className="business-chat-row-meta">
                    <strong>{msg.sender}</strong>
                    <time>
                      {new Date(msg.timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                    </time>
                  </div>
                  <p>{msg.text}</p>
                </div>
              ))
            )}
          </div>

          <form className="business-chat-composer" onSubmit={sendChat} autoComplete="off">
            <input
              type="text"
              autoComplete="off"
              className="text-input text-input-sm"
              placeholder="Escreva uma mensagem..."
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm" aria-label="Enviar mensagem">
              <Send size={14} />
            </button>
          </form>
        </aside>
      </div>
    </div>
  );
};

const RemoteVideoTile: React.FC<{ participant: RemoteParticipant; track: RemoteTrack }> = ({ participant, track }) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);

  return (
    <div className="business-video-tile">
      <video ref={ref} autoPlay playsInline />
      <span className="business-tile-hud">
        <span>{participant.name || participant.identity}</span>
      </span>
    </div>
  );
};
