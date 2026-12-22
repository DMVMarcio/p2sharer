import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface BusinessWorkspaceConfig {
  version: number;
  orgId?: string;
  orgSlug: string;
  tenantUrl: string;
  apiBaseUrl: string;
  brandName?: string;
  accentColor?: string;
  logoUrl?: string;
}

export interface ResolvedBusinessBranding {
  orgId?: string;
  orgSlug: string;
  brandName: string;
  accentColor: string;
  baseColor: string | null;
  logoUrl: string | null;
  welcomeMessage: string | null;
  themeMode: 'dark' | 'light' | 'system';
}

export interface BusinessUser {
  id: string;
  email: string;
  name: string;
  avatarUrl?: string | null;
}

export interface BusinessRoomItem {
  id: string;
  slug: string;
  title: string;
  type: string;
  allowGuests: boolean;
  hasPassword?: boolean;
  enabledApps?: string[];
  joinUrl?: string;
}

export interface BusinessMeetingItem {
  id: string;
  roomId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinCode: string;
  joinUrl?: string;
  status: string;
}

export interface BusinessNotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
}

export interface BusinessPendingInvite {
  id: string;
  orgName: string;
  role: string;
}

export type LivePresenceMap = Record<string, Array<{ identity: string; name: string }>>;

const TOKEN_STORAGE_KEY = 'p2sb_desktop_session_token';

export function getStoredDesktopToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredDesktopToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export async function loadBusinessWorkspaceConfig(): Promise<BusinessWorkspaceConfig | null> {
  if (isTauri()) {
    try {
      const cfg = await invoke<BusinessWorkspaceConfig | null>('read_business_workspace_config');
      if (cfg && cfg.orgSlug && cfg.apiBaseUrl) return cfg;
    } catch {
      return null;
    }
  }

  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const slug = params.get('workspace')?.trim();
    if (slug) {
      const apiBase = params.get('apiBase')?.trim() || 'https://business.p2sharer.com';
      return {
        version: 1,
        orgSlug: slug,
        tenantUrl: `https://${slug}-b.p2sharer.com`,
        apiBaseUrl: apiBase.replace(/\/$/, ''),
        brandName: params.get('brandName')?.trim() || slug,
      };
    }
  }

  return null;
}

export async function resolveBusinessBranding(config: BusinessWorkspaceConfig): Promise<ResolvedBusinessBranding> {
  const fallback: ResolvedBusinessBranding = {
    orgId: config.orgId,
    orgSlug: config.orgSlug,
    brandName: config.brandName?.trim() || config.orgSlug,
    accentColor: config.accentColor?.trim() || '#5b6cf9',
    baseColor: null,
    logoUrl: config.logoUrl?.trim() || null,
    welcomeMessage: null,
    themeMode: 'dark',
  };

  try {
    const host = new URL(config.tenantUrl).host;
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const res = await fetch(`${base}/api/v1/tenant/resolve?host=${encodeURIComponent(host)}`);
    if (!res.ok) return fallback;
    const json = (await res.json()) as {
      data?: {
        matched?: boolean;
        orgId?: string;
        orgSlug?: string;
        orgName?: string;
        divisionName?: string;
        branding?: {
          appName?: string;
          logoUrl?: string;
          accentColor?: string;
          baseColor?: string;
          themeMode?: 'dark' | 'light' | 'system';
          welcomeMessage?: string;
        };
      };
    };
    const d = json.data;
    if (!d?.matched) return fallback;
    const b = d.branding ?? {};
    return {
      orgId: d.orgId || fallback.orgId,
      orgSlug: d.orgSlug || fallback.orgSlug,
      brandName: b.appName?.trim() || d.divisionName || d.orgName || fallback.brandName,
      accentColor: b.accentColor?.trim() || fallback.accentColor,
      baseColor: b.baseColor?.trim() || null,
      logoUrl: b.logoUrl?.trim() || fallback.logoUrl,
      welcomeMessage: b.welcomeMessage?.trim() || null,
      themeMode: b.themeMode || 'dark',
    };
  } catch {
    return fallback;
  }
}

export async function applyNativeBusinessBrand(branding: ResolvedBusinessBranding): Promise<void> {
  document.title = branding.brandName;
  const root = document.documentElement.style;
  root.setProperty('--accent', branding.accentColor);
  root.setProperty('--accent-color', branding.accentColor);
  if (branding.baseColor && /^#[0-9a-fA-F]{6}$/.test(branding.baseColor)) {
    root.setProperty('--business-base-bg', `color-mix(in srgb, ${branding.baseColor} 78%, #05070c)`);
    root.setProperty('--business-surface-bg', `color-mix(in srgb, ${branding.baseColor} 88%, #0f131c)`);
    root.setProperty('--business-card-bg', `color-mix(in srgb, ${branding.baseColor} 92%, #151b2a)`);
  }

  if (!isTauri()) return;
  try {
    await getCurrentWindow().setTitle(branding.brandName);
  } catch {
    // Non-fatal
  }

  if (branding.logoUrl) {
    try {
      const res = await fetch(branding.logoUrl);
      if (res.ok) {
        const bytes = Array.from(new Uint8Array(await res.arrayBuffer()));
        await invoke('apply_window_brand_icon', { iconBytes: bytes });
      }
    } catch {
      // Non-fatal: keep default icon if remote logo fails to decode
    }
  }
}

export class BusinessDesktopClient {
  private readonly baseUrl: string;
  private orgId?: string;

  constructor(apiBaseUrl: string, orgId?: string) {
    this.baseUrl = apiBaseUrl.replace(/\/$/, '');
    this.orgId = orgId;
  }

  setOrgId(orgId?: string) {
    this.orgId = orgId;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const token = getStoredDesktopToken();
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'X-Client-Mode': 'desktop',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(this.orgId ? { 'X-Org-Id': this.orgId } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const raw = (await res.json().catch(() => ({}))) as {
      data?: T;
      message?: string;
      error?: { message?: string };
    } & T;
    if (!res.ok) {
      throw new Error(raw.error?.message || raw.message || `HTTP ${res.status}`);
    }
    return (raw.data !== undefined ? raw.data : raw) as T;
  }

  async login(email: string, password: string): Promise<{ user: BusinessUser; sessionToken?: string }> {
    const res = await this.request<{ user: BusinessUser; sessionToken?: string }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    if (res.sessionToken) setStoredDesktopToken(res.sessionToken);
    return res;
  }

  async logout(): Promise<void> {
    await this.request('/api/v1/auth/logout', { method: 'POST' }).catch(() => {});
    setStoredDesktopToken(null);
  }

  portalMe() {
    const qs = this.orgId ? `?orgId=${encodeURIComponent(this.orgId)}` : '';
    return this.request<{
      user: BusinessUser;
      portal: {
        role: string;
        permissions: string[];
        organization: { id: string; name: string; slug: string };
      } | null;
    }>(`/api/v1/portal/me${qs}`);
  }

  listRooms() {
    return this.request<{ rooms: BusinessRoomItem[] }>('/api/v1/portal/rooms');
  }

  createRoom(input: { title: string; allowGuests: boolean; password?: string }) {
    return this.request<{ room: BusinessRoomItem }>('/api/v1/portal/rooms', {
      method: 'POST',
      body: JSON.stringify({
        title: input.title,
        type: 'persistent',
        allowGuests: input.allowGuests,
        waitingRoom: false,
        preferredRegion: 'auto',
        password: input.password || undefined,
      }),
    });
  }

  deleteRoom(roomId: string) {
    return this.request<{ deleted: boolean }>(`/api/v1/portal/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
    });
  }

  listMeetings() {
    return this.request<{ meetings: BusinessMeetingItem[] }>('/api/v1/portal/meetings');
  }

  listLivePresence() {
    return this.request<{ presence: LivePresenceMap }>('/api/v1/portal/rooms/live-presence');
  }

  scheduleMeeting(input: {
    title: string;
    startsAt: string;
    endsAt: string;
    allowGuests: boolean;
    attendeeEmails?: string[];
  }) {
    return this.request<{ meeting: BusinessMeetingItem }>('/api/v1/portal/meetings', {
      method: 'POST',
      body: JSON.stringify({ ...input, preferredRegion: 'auto' }),
    });
  }

  listNotifications() {
    return this.request<{
      notifications: BusinessNotificationItem[];
      unreadCount: number;
      pendingInvitations: BusinessPendingInvite[];
    }>('/api/v1/notifications');
  }

  markAllNotificationsRead() {
    return this.request<{ ok: boolean }>('/api/v1/notifications/read-all', { method: 'POST' });
  }

  acceptInvitation(id: string) {
    return this.request<{ accepted: boolean; orgId: string }>(`/api/v1/invitations/${id}/accept`, { method: 'POST' });
  }

  declineInvitation(id: string) {
    return this.request<{ declined: boolean }>(`/api/v1/invitations/${id}/decline`, { method: 'POST' });
  }

  joinRoomSession(orgSlug: string, code: string, participantName: string, password?: string) {
    return this.request<{
      session: { endpointUrl: string; token: string; roomName: string };
      room: { id: string; slug: string; title: string; enabledApps?: string[] };
    }>(`/api/v1/join/${encodeURIComponent(orgSlug)}/${encodeURIComponent(code)}/session`, {
      method: 'POST',
      body: JSON.stringify({ participantName, password: password || undefined }),
    });
  }
}

export type RealtimeStatus = 'connected' | 'reconnecting' | 'offline';

export function connectBusinessRealtime(
  apiBaseUrl: string,
  token: string,
  onEvent: (eventType: string) => void,
  onStatus: (status: RealtimeStatus) => void,
): () => void {
  let disposed = false;
  let es: EventSource | null = null;
  let retryMs = 1500;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const events = [
    'branding.updated',
    'room.presence',
    'room.updated',
    'meeting.updated',
    'notification.created',
    'invitation.updated',
    'member.updated',
  ];

  const connect = () => {
    if (disposed) return;
    onStatus('reconnecting');
    const url = `${apiBaseUrl.replace(/\/$/, '')}/api/v1/realtime/stream?token=${encodeURIComponent(token)}`;
    es = new EventSource(url);

    es.addEventListener('connected', () => {
      retryMs = 1500;
      onStatus('connected');
    });

    es.onopen = () => {
      retryMs = 1500;
      onStatus('connected');
    };

    for (const evName of events) {
      es.addEventListener(evName, () => onEvent(evName));
    }

    es.onerror = () => {
      es?.close();
      es = null;
      if (disposed) return;
      onStatus('reconnecting');
      retryTimer = setTimeout(() => {
        retryMs = Math.min(15_000, Math.round(retryMs * 1.8));
        connect();
      }, retryMs);
    };
  };

  connect();

  return () => {
    disposed = true;
    if (retryTimer) clearTimeout(retryTimer);
    es?.close();
    es = null;
    onStatus('offline');
  };
}
