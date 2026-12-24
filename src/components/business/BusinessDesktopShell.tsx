import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  Bell,
  CalendarClock,
  CalendarPlus,
  Check,
  CheckCheck,
  Copy,
  ExternalLink,
  GripVertical,
  KeyRound,
  LockKeyhole,
  LogIn,
  LogOut,
  Minus,
  Moon,
  Plus,
  Square,
  Sun,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { roomBannerHue } from '../../core/room/room_banner_image';
import { t } from '../../i18n';
import { useAppTheme } from '../../hooks/useAppTheme';
import { useLocale } from '../../hooks/useLocale';
import { useModal } from '../../hooks/useModal';
import { useSortableGrid } from '../../hooks/ui/useSortableGrid';
import { showToast } from '../../hooks/useToast';
import type { BusinessDisconnectCause } from '../../services/business_media_transport';
import { setPrivateReportTerms } from '../../services/diagnostic_reports';
import {
  applyNativeBusinessBrand,
  BusinessApiError,
  BusinessDesktopClient,
  businessRoomUrl,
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
import { BusinessRoomEntryDialogs } from './room/BusinessRoomEntryDialogs';
import { participantColor } from '../../core/profile/participant_color';
import { useBusinessRoomEntry, type JoinedBusinessRoom, type RoomEntryRequest } from './room/useBusinessRoomEntry';
import './BusinessDesktopShell.css';

const BusinessRoomView = lazy(() => import('./room/BusinessRoomView').then((m) => ({ default: m.BusinessRoomView })));
const SettingsModal = lazy(() =>
  import('../modals/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);

interface ActiveSession {
  joined: JoinedBusinessRoom;
  roomTitle: string;
  joinUrl: string;
  hasPassword: boolean;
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

const ROOM_EXIT_MESSAGES: Record<Exclude<BusinessDisconnectCause, 'left'>, string> = {
  removed: 'business.room.removed',
  ended: 'business.room.ended',
  lost: 'business.room.disconnected',
};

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
  const [permissions, setPermissions] = useState<string[]>([]);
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

  // Active LiveKit room
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);
  const [admissionRevision, setAdmissionRevision] = useState(0);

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
        setPermissions(res.portal?.permissions ?? []);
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

  useEffect(() => {
    setPrivateReportTerms('business-workspace', [
      ...(user ? [user.name, user.email] : []),
      ...rooms.flatMap((room) => [room.title, room.slug]),
      ...meetings.flatMap((meeting) => [meeting.title, meeting.joinCode]),
      ...(activeSession ? [activeSession.roomTitle, activeSession.joined.room.slug] : []),
    ]);
  }, [user, rooms, meetings, activeSession]);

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
        } else if (evType === 'room.admission') {
          setAdmissionRevision((revision) => revision + 1);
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

  const [ssoWaiting, setSsoWaiting] = useState(false);
  const ssoCancelRef = useRef<boolean>(false);

  useEffect(() => {
    return () => {
      ssoCancelRef.current = true;
    };
  }, []);

  const handleSsoSignIn = async () => {
    setAuthError(null);
    setSsoWaiting(true);
    ssoCancelRef.current = false;
    try {
      const { loginUrl, pollToken } = await client.startDesktopSso(branding.orgSlug || config.orgSlug);
      if (isTauri()) {
        await openUrl(loginUrl);
      } else {
        window.open(loginUrl, '_blank', 'noopener,noreferrer');
      }
      const deadline = Date.now() + 5 * 60 * 1000;
      while (!ssoCancelRef.current && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (ssoCancelRef.current) return;
        const status = await client.pollDesktopSso(pollToken);
        if (status.status === 'completed') {
          setStoredDesktopToken(status.sessionToken);
          const meClient = new BusinessDesktopClient(config.apiBaseUrl, orgId || branding.orgId);
          const me = await meClient.portalMe();
          setUser(me.user);
          setPermissions(me.portal?.permissions ?? []);
          if (me.portal?.organization.id) setOrgId(me.portal.organization.id);
          return;
        }
        if (status.status === 'error') {
          setAuthError(t('business.shell.ssoFailed'));
          return;
        }
      }
      if (!ssoCancelRef.current) {
        setAuthError(t('business.shell.ssoFailed'));
      }
    } catch {
      if (!ssoCancelRef.current) setAuthError(t('business.shell.ssoFailed'));
    } finally {
      setSsoWaiting(false);
    }
  };

  const handleCancelSso = () => {
    ssoCancelRef.current = true;
    setSsoWaiting(false);
  };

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
      setPermissions(me?.portal?.permissions ?? []);
      if (me?.portal?.organization.id) setOrgId(me.portal.organization.id);
      setPassword('');
    } catch (err) {
      const rejected = err instanceof BusinessApiError && err.code === 'INVALID_CREDENTIALS';
      setAuthError(t(rejected ? 'business.shell.badCredentials' : 'business.shell.signInFailed'));
    } finally {
      setAuthSubmitting(false);
    }
  };

  const roomEntry = useBusinessRoomEntry(
    client,
    config.orgSlug,
    (joined, request) => {
      setJoinCodeOpen(false);
      setManualCode('');
      setManualCodePass('');
      setActiveSession({
        joined,
        roomTitle: joined.room.title || request.title,
        joinUrl: request.joinUrl,
        hasPassword: rooms.some((room) => room.id === joined.room.id && room.hasPassword),
      });
    },
    (message) => {
      if (user) showToast(message, 4500, 'error');
      else setAuthError(message);
    },
  );
  const joiningRoomCode = roomEntry.joiningCode;

  const handleGuestJoinSubmit = (e: FormEvent) => {
    e.preventDefault();
    const code = guestCode.trim();
    const participantName = guestName.trim();
    if (!code || !participantName) return;
    setAuthError(null);
    void roomEntry.enter({
      code,
      title: code,
      joinUrl: businessRoomUrl(config, code),
      participantName,
      password: guestPassword || undefined,
    });
  };

  const handleRoomExit = (cause: BusinessDisconnectCause) => {
    setActiveSession(null);
    if (cause !== 'left') showToast(t(ROOM_EXIT_MESSAGES[cause]), 5000, cause === 'lost' ? 'error' : 'info');
    void refreshPresenceOnly();
  };

  const handleLogout = async () => {
    await client.logout();
    setUser(null);
    setPermissions([]);
    setRooms([]);
    setMeetings([]);
    setPresence({});
    setNotifications([]);
    setPendingInvites([]);
    setUnreadCount(0);
    setActiveSession(null);
  };

  const handleEnterRoom = (request: Omit<RoomEntryRequest, 'participantName'>) => {
    if (user) void roomEntry.enter({ ...request, participantName: user.name });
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
      showToast(t('business.shell.meetingScheduled'), 3500, 'success');
      void loadWorkspaceData(true);
    } catch {
      showToast(t('business.shell.scheduleFailed'), 4500, 'error');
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
      showToast(t('business.shell.roomCreated'), 3200, 'success');
      void loadWorkspaceData(true);
    } catch (err) {
      const full = err instanceof BusinessApiError && err.code === 'ROOM_LIMIT_REACHED';
      showToast(t(full ? 'business.shell.roomLimit' : 'business.shell.createFailed'), 4500, 'error');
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
      showToast(t('business.shell.roomDeleted'), 3000, 'success');
      void loadWorkspaceData(true);
    } catch {
      showToast(t('business.shell.deleteFailed'), 4500, 'error');
    } finally {
      setDeletingBusy(false);
    }
  };

  const answerInvitation = async (id: string, accept: boolean) => {
    try {
      if (accept) await client.acceptInvitation(id);
      else await client.declineInvitation(id);
      if (accept) showToast(t('business.shell.inviteAccepted'), 3500, 'success');
    } catch {
      showToast(t('business.room.actionFailed'), 3500, 'error');
    }
    void loadWorkspaceData(true);
  };

  const handleCopyLink = (url: string) => {
    void navigator.clipboard.writeText(url);
    showToast(t('business.shell.linkCopied'), 2800, 'success');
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

  const canManageRooms = permissions.includes('rooms.manage');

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
      ? t('business.shell.realtimeOn')
      : realtimeStatus === 'reconnecting'
        ? t('business.room.reconnecting')
        : t('business.shell.offline');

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
          {/* Tauri's drag region already toggles maximize on double click; a second handler here would undo it. */}
          <div className="window-titlebar-drag" data-tauri-drag-region="deep">
            {branding.logoUrl ? (
              <img src={branding.logoUrl} alt="" className="business-titlebar-logo" draggable={false} />
            ) : (
              <span className="business-titlebar-badge" aria-hidden="true">
                {branding.brandName.slice(0, 1).toUpperCase()}
              </span>
            )}
            <span className="window-titlebar-title">
              {activeSession ? `${branding.brandName} - ${activeSession.roomTitle}` : branding.brandName}
            </span>
          </div>

          <div className="window-caption-controls" role="group" aria-label={t('message.a64ca0dc164b')}>
            <Tooltip content={t('message.3fc5f90b27f1')}>
              <button
                type="button"
                className="btn window-caption-button"
                aria-label={t('message.3fc5f90b27f1')}
                onClick={() => runWindowAction('minimize')}
              >
                <Minus size={12} aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={maximized ? t('message.eda02893d340') : t('message.092b9ccfbf63')}>
              <button
                type="button"
                className="btn window-caption-button"
                aria-label={maximized ? t('message.eda02893d340') : t('message.092b9ccfbf63')}
                onClick={() => runWindowAction('toggleMaximize')}
              >
                {maximized ? <Copy size={11} aria-hidden="true" /> : <Square size={11} aria-hidden="true" />}
              </button>
            </Tooltip>
            <Tooltip content={t('message.0f2bd88ef0ac')}>
              <button
                type="button"
                className="btn window-caption-button window-caption-close"
                aria-label={t('message.0f2bd88ef0ac')}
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
                  tooltip={t('business.shell.copyInvite')}
                  aria-label={t('business.shell.copyInvite')}
                  className="btn btn-secondary btn-sm header-room-action"
                  onClick={() => handleCopyLink(activeSession.joinUrl)}
                >
                  <AppIcon name="copy" size={14} />
                  <span>{t('header.invite')}</span>
                </TooltipButton>
              </div>
            )}
          </div>

          <div className="header-user-info">
            {user && (
              <TooltipButton
                tooltip={t('business.shell.notifications')}
                aria-label={t('business.shell.notifications')}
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
                aria-label={t('business.shell.accountMenu')}
                className="user-pill is-home-avatar"
                onClick={(event) =>
                  openContextMenu(
                    event,
                    [
                      {
                        id: 'portal',
                        label: t('business.shell.openPortal'),
                        icon: <ExternalLink size={15} />,
                        onSelect: openWebPortal,
                      },
                      {
                        id: 'theme',
                        label: themeMode === 'light' ? t('business.shell.darkTheme') : t('business.shell.lightTheme'),
                        icon: themeMode === 'light' ? <Moon size={15} /> : <Sun size={15} />,
                        onSelect: toggleTheme,
                      },
                      {
                        id: 'logout',
                        label: t('business.shell.signOut'),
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
              tooltip={t('message.76b0fb6ad189')}
              aria-label={t('message.76b0fb6ad189')}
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
            <Suspense fallback={null}>
              <BusinessRoomView
                client={client}
                joined={activeSession.joined}
                admissionRevision={admissionRevision}
                onExit={handleRoomExit}
              />
            </Suspense>
          ) : authBooting ? (
            <div className="business-auth-view">
              <span className="loading-spinner" aria-label={t('business.shell.loading')} />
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
                      <p>{branding.welcomeMessage || t('business.shell.welcome')}</p>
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
                      <span>{t('business.shell.companyAccount')}</span>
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
                      <span>{t('business.room.guest')}</span>
                    </button>
                  </div>

                  {authError && <div className="business-inline-error">{authError}</div>}

                  {authMode === 'login' ? (
                    <form onSubmit={handleLoginSubmit} autoComplete="off" className="business-form-stack">
                      <div className="form-group">
                        <label htmlFor="biz-login-email">{t('business.shell.workEmail')}</label>
                        <input
                          id="biz-login-email"
                          type="email"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder={t('business.shell.emailExample')}
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-login-pass">{t('business.shell.password')}</label>
                        <input
                          id="biz-login-pass"
                          type="password"
                          required
                          autoComplete="off"
                          className="text-input"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                        />
                      </div>
                      <button type="submit" className="btn btn-primary" disabled={authSubmitting || ssoWaiting}>
                        <LogIn size={16} />
                        <span>{authSubmitting ? t('business.shell.signingIn') : t('business.shell.signIn')}</span>
                      </button>
                      {branding.ssoEnabled &&
                        (ssoWaiting ? (
                          <button type="button" className="btn btn-secondary" onClick={handleCancelSso}>
                            <span className="loading-spinner" style={{ width: 14, height: 14 }} aria-hidden="true" />
                            <span>{t('business.shell.ssoWaiting')}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={authSubmitting}
                            onClick={() => void handleSsoSignIn()}
                          >
                            <KeyRound size={15} aria-hidden="true" />
                            <span>{t('business.shell.signInSso')}</span>
                          </button>
                        ))}
                    </form>
                  ) : (
                    <form onSubmit={handleGuestJoinSubmit} autoComplete="off" className="business-form-stack">
                      <div className="form-group">
                        <label htmlFor="biz-guest-name">{t('business.shell.yourName')}</label>
                        <input
                          id="biz-guest-name"
                          type="text"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder={t('business.shell.guestNameHint')}
                          value={guestName}
                          onChange={(e) => setGuestName(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-guest-code">{t('business.shell.roomOrMeetingCode')}</label>
                        <input
                          id="biz-guest-code"
                          type="text"
                          required
                          autoComplete="off"
                          className="text-input"
                          placeholder={t('business.shell.codeExample')}
                          value={guestCode}
                          onChange={(e) => setGuestCode(e.target.value)}
                        />
                      </div>
                      <div className="form-group">
                        <label htmlFor="biz-guest-pass">{t('business.shell.passwordOptional')}</label>
                        <input
                          id="biz-guest-pass"
                          type="password"
                          autoComplete="off"
                          className="text-input"
                          placeholder={t('business.shell.passwordIfNeeded')}
                          value={guestPassword}
                          onChange={(e) => setGuestPassword(e.target.value)}
                        />
                      </div>
                      <button type="submit" className="btn btn-primary" disabled={Boolean(joiningRoomCode)}>
                        <AppIcon name="sign-in" size={16} />
                        <span>{joiningRoomCode ? t('business.room.joining') : t('message.f1388bfdc0f9')}</span>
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
                  <h1 className="home-greeting-title">{t('business.shell.greeting', { v0: user.name })}</h1>
                  <p className="home-greeting-version">
                    {branding.brandName} • {realtimeLabel}
                  </p>
                </header>

                <div className="home-actions">
                  {canManageRooms && (
                    <>
                      <button
                        type="button"
                        className="btn btn-primary home-action-pill"
                        onClick={() => setCreateRoomOpen(true)}
                      >
                        <Plus size={17} />
                        <span>{t('home.newRoom')}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-outline home-action-pill"
                        onClick={() => setScheduleOpen(true)}
                      >
                        <CalendarPlus size={17} />
                        <span>{t('business.shell.scheduleMeeting')}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-outline home-action-pill"
                    onClick={() => setJoinCodeOpen(true)}
                  >
                    <AppIcon name="sign-in" size={17} />
                    <span>{t('business.shell.joinByCode')}</span>
                  </button>
                  <TooltipButton
                    tooltip={t('business.shell.openPortal')}
                    aria-label={t('business.shell.openPortal')}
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
                      <h2 id="biz-rooms-title">{t('business.shell.persistentRooms')}</h2>
                      <SavedRoomsSearch query={roomSearch} onQueryChange={setRoomSearch} />
                    </div>
                  </div>

                  {loadingWorkspace && rooms.length === 0 ? (
                    <div className="saved-rooms-empty">
                      <span className="loading-spinner" aria-label={t('business.shell.loading')} />
                    </div>
                  ) : filteredRooms.length === 0 ? (
                    <div className="saved-rooms-empty is-entering">
                      <strong>
                        {roomSearch.trim() ? t('business.shell.noRoomsFound') : t('business.shell.noRooms')}
                      </strong>
                      <p>
                        {roomSearch.trim() ? t('business.shell.noRoomsFoundHint') : t('business.shell.noRoomsHint')}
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
                        const joinUrl = room.joinUrl || businessRoomUrl(config, room.slug);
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
                                  label: t('message.f1388bfdc0f9'),
                                  icon: <AppIcon name="sign-in" size={15} />,
                                  onSelect: () => handleEnterRoom({ code: room.slug, title: room.title, joinUrl }),
                                },
                                {
                                  id: 'copy',
                                  label: t('business.shell.copyInvite'),
                                  icon: <AppIcon name="copy" size={15} />,
                                  onSelect: () => handleCopyLink(joinUrl),
                                },
                                ...(canManageRooms
                                  ? [
                                      {
                                        id: 'delete',
                                        label: t('business.shell.deleteRoom'),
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
                                  aria-label={t('business.shell.reorderNamed', { v0: room.title })}
                                  disabled={orderedRooms.length < 2 || isFilteringRooms}
                                  {...sortable.handleProps(room.id)}
                                >
                                  <GripVertical size={15} />
                                </button>
                                {canManageRooms && (
                                  <TooltipButton
                                    className="btn saved-room-remove"
                                    onClick={() => setDeletingRoom(room)}
                                    tooltip={t('business.shell.deleteNamed', { v0: room.title })}
                                    aria-label={t('business.shell.deleteNamed', { v0: room.title })}
                                  >
                                    <Trash2 size={14} aria-hidden="true" />
                                  </TooltipButton>
                                )}
                              </div>
                              {activeParticipants.length > 0 && (
                                <ActivityParticipants
                                  className="saved-room-participants"
                                  maxVisible={4}
                                  ariaLabel={t('business.shell.peopleLive', { v0: activeParticipants.length })}
                                  people={activeParticipants.map((p) => ({
                                    id: p.identity,
                                    name: p.name,
                                    color: participantColor(p.identity || p.name),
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
                                      ? t('business.shell.openToGuests')
                                      : t('business.shell.teamOnly')}
                                </span>
                                <div className="saved-room-code-row">
                                  <span className="saved-room-id">{`#${room.slug}`}</span>
                                  {room.hasPassword && <LockKeyhole size={11} aria-label={t('message.b7ceb0729ce2')} />}
                                </div>
                              </div>

                              <div className="saved-room-actions">
                                <button
                                  type="button"
                                  className="btn btn-outline saved-room-enter"
                                  disabled={isJoining}
                                  onClick={() => handleEnterRoom({ code: room.slug, title: room.title, joinUrl })}
                                >
                                  <AppIcon name="sign-in" size={15} />
                                  <span>{isJoining ? t('business.shell.joining') : t('business.room.join')}</span>
                                </button>
                                <TooltipButton
                                  className="btn saved-room-icon-button"
                                  tooltip={t('business.shell.copyInvite')}
                                  aria-label={t('business.shell.copyLinkOf', { v0: room.title })}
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
                      <h2 id="biz-meetings-title">{t('business.shell.meetings')}</h2>
                    </div>
                  </div>

                  {activeMeetings.length === 0 ? (
                    <div className="saved-rooms-empty is-entering">
                      <strong>{t('business.shell.noMeetings')}</strong>
                      <p>{t('business.shell.noMeetingsHint')}</p>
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
                        const joinUrl = m.joinUrl || businessRoomUrl(config, m.joinCode);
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
                                      ? t('business.shell.peopleLive', { v0: activeParticipants.length })
                                      : t('business.shell.inProgress')}
                                  </span>
                                </span>
                              )}
                              {activeParticipants.length > 0 && (
                                <ActivityParticipants
                                  className="saved-room-participants"
                                  maxVisible={4}
                                  ariaLabel={t('business.shell.peopleLive', { v0: activeParticipants.length })}
                                  people={activeParticipants.map((p) => ({
                                    id: p.identity,
                                    name: p.name,
                                    color: participantColor(p.identity || p.name),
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
                                  onClick={() => handleEnterRoom({ code: m.joinCode, title: m.title, joinUrl })}
                                >
                                  <AppIcon name="sign-in" size={15} />
                                  <span>{isJoining ? t('business.shell.joining') : t('business.room.join')}</span>
                                </button>
                                <TooltipButton
                                  className="btn saved-room-icon-button"
                                  tooltip={t('business.shell.copyInvite')}
                                  aria-label={t('business.shell.copyLinkOf', { v0: m.title })}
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
          title={t('business.shell.scheduleMeeting')}
          subtitle={t('business.shell.scheduleHint')}
          icon={<CalendarPlus size={18} />}
          busy={schedSubmitting}
          onClose={() => setScheduleOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={schedSubmitting}>
                {t('business.room.cancel')}
              </button>
              <button
                type="submit"
                form="biz-schedule-form"
                className="btn btn-primary"
                disabled={schedSubmitting || !schedTitle.trim()}
              >
                {schedSubmitting ? t('business.shell.scheduling') : t('business.shell.scheduleMeeting')}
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
              <label htmlFor="biz-sched-title">{t('business.shell.meetingTitle')}</label>
              <input
                id="biz-sched-title"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.meetingExample')}
                value={schedTitle}
                onChange={(e) => setSchedTitle(e.target.value)}
              />
            </div>
            <div className="business-form-grid-2">
              <div className="form-group">
                <label htmlFor="biz-sched-start">{t('business.shell.start')}</label>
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
                <label htmlFor="biz-sched-end">{t('business.shell.end')}</label>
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
              <label htmlFor="biz-sched-emails">{t('business.shell.guestEmails')}</label>
              <input
                id="biz-sched-emails"
                type="text"
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.emailExample')}
                value={schedEmails}
                onChange={(e) => setSchedEmails(e.target.value)}
              />
            </div>
            <label className="business-switch-row">
              <span>{t('business.shell.allowGuests')}</span>
              <span className="modern-switch">
                <input type="checkbox" checked={schedGuests} onChange={(e) => setSchedGuests(e.target.checked)} />
                <span className="switch-slider" />
              </span>
            </label>
          </form>
        </ModalDialog>
      )}

      {/* Canonical ModalDialog: Join by Code */}
      {joinCodeOpen && (roomEntry.step.kind === 'idle' || roomEntry.step.kind === 'joining') && (
        <ModalDialog
          title={t('business.shell.joinByCode')}
          subtitle={t('business.shell.joinByCodeHint')}
          icon={<AppIcon name="sign-in" size={18} />}
          busy={Boolean(joiningRoomCode)}
          onClose={() => setJoinCodeOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                {t('business.room.cancel')}
              </button>
              <button
                type="submit"
                form="biz-join-code-form"
                className="btn btn-primary"
                disabled={!manualCode.trim() || Boolean(joiningRoomCode)}
              >
                {joiningRoomCode ? t('business.shell.joining') : t('business.room.join')}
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
              handleEnterRoom({
                code: clean,
                title: clean,
                joinUrl: businessRoomUrl(config, clean),
                password: manualCodePass || undefined,
              });
            }}
          >
            <div className="form-group">
              <label htmlFor="biz-manual-code">{t('message.f58b85570398')}</label>
              <input
                id="biz-manual-code"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.codeExample')}
                value={manualCode}
                onChange={(e) => setManualCode(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="biz-manual-pass">{t('business.shell.passwordOptional')}</label>
              <input
                id="biz-manual-pass"
                type="password"
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.passwordIfNeeded')}
                value={manualCodePass}
                onChange={(e) => setManualCodePass(e.target.value)}
              />
            </div>
          </form>
        </ModalDialog>
      )}

      <BusinessRoomEntryDialogs step={roomEntry.step} onConfirm={roomEntry.confirm} onCancel={roomEntry.cancel} />

      {/* Canonical ModalDialog: Notifications & Invites */}
      {notifOpen && (
        <ModalDialog
          title={t('business.shell.notifications')}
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
                  <span>{t('business.shell.markAllRead')}</span>
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={close}>
                {t('message.0f2bd88ef0ac')}
              </button>
            </>
          )}
        >
          <div className="business-notif-list">
            {pendingInvites.map((inv) => (
              <div key={inv.id} className="business-notif-item is-unread">
                <div className="business-notif-item-header">
                  <strong>{t('business.shell.inviteTo', { v0: inv.orgName })}</strong>
                </div>
                <p>{t('business.shell.inviteBody')}</p>
                <div className="business-notif-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      void answerInvitation(inv.id, true);
                    }}
                  >
                    <Check size={14} />
                    <span>{t('remoteControl.accept')}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      void answerInvitation(inv.id, false);
                    }}
                  >
                    {t('remoteControl.decline')}
                  </button>
                </div>
              </div>
            ))}

            {notifications.length === 0 && pendingInvites.length === 0 ? (
              <div className="saved-rooms-empty">
                <strong>{t('business.shell.allCaughtUp')}</strong>
                <p>{t('business.shell.noNotifications')}</p>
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
          title={t('business.shell.newRoomTitle')}
          subtitle={t('business.shell.newRoomHint')}
          icon={<Plus size={18} />}
          busy={creatingRoom}
          onClose={() => setCreateRoomOpen(false)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={creatingRoom}>
                {t('business.room.cancel')}
              </button>
              <button
                type="submit"
                form="biz-create-room-form"
                className="btn btn-primary"
                disabled={creatingRoom || !newRoomTitle.trim()}
              >
                {creatingRoom ? t('business.shell.creating') : t('business.shell.createRoom')}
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
              <label htmlFor="biz-new-room-title">{t('message.c59a35b4105b')}</label>
              <input
                id="biz-new-room-title"
                type="text"
                required
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.roomExample')}
                value={newRoomTitle}
                onChange={(e) => setNewRoomTitle(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="biz-new-room-pass">{t('business.shell.passwordOptional')}</label>
              <input
                id="biz-new-room-pass"
                type="password"
                autoComplete="off"
                className="text-input"
                placeholder={t('business.shell.noPasswordHint')}
                value={newRoomPass}
                onChange={(e) => setNewRoomPass(e.target.value)}
              />
            </div>
            <label className="business-switch-row">
              <span>{t('business.shell.allowGuests')}</span>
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
          title={t('business.shell.deleteRoom')}
          icon={<Trash2 size={18} />}
          busy={deletingBusy}
          onClose={() => setDeletingRoom(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close} disabled={deletingBusy}>
                {t('business.room.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={deletingBusy}
                onClick={() => void handleConfirmDeleteRoom()}
              >
                {deletingBusy ? t('business.shell.deleting') : t('business.shell.deleteRoom')}
              </button>
            </>
          )}
        >
          <p>{t('business.shell.deleteConfirm', { v0: deletingRoom.title })}</p>
        </ModalDialog>
      )}

      {/* Official P2Sharer SettingsModal (hide P2P network tab in Business mode) */}
      <Suspense fallback={null}>{activeModal === 'settings' && <SettingsModal businessMode />}</Suspense>

      <ToastContainer />
    </>
  );
};
