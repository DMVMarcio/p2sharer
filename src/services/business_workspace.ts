import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { logDiagnostic } from '../core/logger.ts';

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
  ssoEnabled?: boolean;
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

/** Error answered by the workspace API; `code` is stable while the message is not translated. */
export class BusinessApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Everything else in a path is an identifier: a room code, a company name, a person's invitation.
const ROUTE_WORDS = new Set(
  (
    'api v1 auth login logout sso desktop start poll portal me rooms meetings live-presence notifications read-all ' +
    'tenant resolve realtime stream invitations accept decline join session messages apps state drive documents admissions moderation capture'
  ).split(' '),
);

/** The route of a request without the identifiers and the query it carries, safe to write to a log. */
export function routeShape(path: string): string {
  return path
    .split('?')[0]
    .split('/')
    .map((part) => (!part || ROUTE_WORDS.has(part) ? part : ':id'))
    .join('/');
}

const REPEATED_FAILURE_MS = 60_000;
const lastFailures = new Map<string, number>();

/** Polling repeats the same failure every few seconds; one line a minute tells the same story. */
function logRequestFailure(method: string, path: string, startedAt: number, details: Record<string, unknown>): void {
  const route = routeShape(path);
  const key = `${method} ${route} ${details.status ?? 'network'}`;
  const now = performance.now();
  if (now - (lastFailures.get(key) ?? -Infinity) < REPEATED_FAILURE_MS) return;
  lastFailures.set(key, now);
  logDiagnostic('WARN', 'business.api', 'Workspace request failed', {
    method,
    route,
    ...details,
    elapsedMs: Math.round(now - startedAt),
  });
}

export interface BusinessRoomPublicInfo {
  room: { title: string; requiresPassword: boolean; recorded: boolean; transcribed: boolean };
}

export interface BusinessRoomJoinInput {
  participantName: string;
  password?: string;
  admissionToken?: string;
}

export interface BusinessRoomMessageRecord {
  id: string;
  senderIdentity: string;
  senderName: string;
  body: string;
  createdAt: string;
}

export interface BusinessRoomJoinResult {
  /** Null while the guest is in the waiting room. */
  session: { endpointUrl: string; token: string } | null;
  chatToken?: string;
  participantIdentity?: string;
  admission: { status: 'waiting' | 'admitted'; token: string } | null;
  room: { id: string; slug: string; title: string; enabledApps?: string[] };
  organization: { id: string };
  canModerate?: boolean;
  /** What the workspace allows a host to start. */
  capture?: { recording: boolean; transcription: boolean };
  qualityPolicy?: { maxVideoBitrateKbps: number };
}

export interface BusinessRoomAdmission {
  id: string;
  displayName: string;
}

export type BusinessRoomModeration =
  { action: 'mute'; identity: string } | { action: 'remove'; identity: string } | { action: 'end' };

export type BusinessCaptureKind = 'recording' | 'transcription';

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
    ssoEnabled: false,
  };

  const startedAt = performance.now();
  try {
    const host = new URL(config.tenantUrl).host;
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const res = await fetch(`${base}/api/v1/tenant/resolve?host=${encodeURIComponent(host)}`);
    if (!res.ok) {
      logRequestFailure('GET', '/api/v1/tenant/resolve', startedAt, { status: res.status });
      return fallback;
    }
    const json = (await res.json()) as {
      data?: {
        matched?: boolean;
        orgId?: string;
        orgSlug?: string;
        orgName?: string;
        divisionName?: string;
        ssoEnabled?: boolean;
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
      ssoEnabled: d.ssoEnabled === true,
    };
  } catch (error) {
    logRequestFailure('GET', '/api/v1/tenant/resolve', startedAt, {
      error: error instanceof Error ? error.message : String(error),
    });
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

/** Room link on the workspace's own website, for when the API did not send one. */
export function businessRoomUrl(config: BusinessWorkspaceConfig, code: string): string {
  return `${config.tenantUrl.replace(/\/$/, '')}/r/${encodeURIComponent(code)}`;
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
    const method = init?.method ?? 'GET';
    const startedAt = performance.now();
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        'X-Client-Mode': 'desktop',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(this.orgId ? { 'X-Org-Id': this.orgId } : {}),
        ...(init?.headers ?? {}),
      },
    }).catch((error: unknown) => {
      logRequestFailure(method, path, startedAt, { error: error instanceof Error ? error.message : String(error) });
      throw error;
    });
    const raw = (await res.json().catch(() => ({}))) as {
      data?: T;
      message?: string;
      code?: string;
      error?: { message?: string };
    } & T;
    if (!res.ok) {
      logRequestFailure(method, path, startedAt, { status: res.status, code: raw.code });
      throw new BusinessApiError(raw.error?.message || raw.message || `HTTP ${res.status}`, res.status, raw.code);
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

  startDesktopSso(orgSlug: string): Promise<{ loginUrl: string; pollToken: string }> {
    return this.request<{ loginUrl: string; pollToken: string }>(
      `/api/v1/sso/${encodeURIComponent(orgSlug)}/desktop/start`,
      { method: 'POST' },
    );
  }

  pollDesktopSso(
    pollToken: string,
  ): Promise<
    | { status: 'pending' }
    | { status: 'completed'; sessionToken: string; orgSlug: string }
    | { status: 'error'; code: string }
  > {
    return this.request(`/api/v1/sso/desktop/poll?token=${encodeURIComponent(pollToken)}`);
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

  getPublicRoomInfo(orgSlug: string, code: string) {
    return this.request<BusinessRoomPublicInfo>(
      `/api/v1/join/${encodeURIComponent(orgSlug)}/${encodeURIComponent(code)}`,
    );
  }

  joinRoomSession(orgSlug: string, code: string, input: BusinessRoomJoinInput) {
    return this.request<BusinessRoomJoinResult>(
      `/api/v1/join/${encodeURIComponent(orgSlug)}/${encodeURIComponent(code)}/session`,
      { method: 'POST', body: JSON.stringify({ ...input, password: input.password || undefined }) },
    );
  }

  listRoomMessages(roomId: string, chatToken: string) {
    return this.request<{ messages: BusinessRoomMessageRecord[] }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/messages`,
      { headers: { 'X-Room-Chat-Token': chatToken } },
    );
  }

  postRoomMessage(roomId: string, chatToken: string, input: { id?: string; body: string }) {
    return this.request<{ message: BusinessRoomMessageRecord | null }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/messages`,
      {
        method: 'POST',
        headers: { 'X-Room-Chat-Token': chatToken },
        body: JSON.stringify(input),
      },
    );
  }

  getRoomAppsState(roomId: string, chatToken: string) {
    return this.request<{ instances: unknown[]; snapshots: Record<string, unknown>; updatedAt: string | null }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/apps/state`,
      { headers: { 'X-Room-Chat-Token': chatToken } },
    );
  }

  saveRoomAppsState(
    roomId: string,
    chatToken: string,
    input: { instances: unknown[]; snapshots: Record<string, unknown> },
  ) {
    return this.request<{ ok: boolean }>(`/api/v1/rooms/${encodeURIComponent(roomId)}/apps/state`, {
      method: 'PUT',
      headers: { 'X-Room-Chat-Token': chatToken },
      body: JSON.stringify(input),
    });
  }

  listRoomDriveDocuments(roomId: string, chatToken: string, kind: 'notepad' | 'whiteboard') {
    return this.request<{
      documents: Array<{ id: string; name: string; filename: string; sizeBytes: number; updatedAt: number }>;
    }>(`/api/v1/rooms/${encodeURIComponent(roomId)}/drive/documents?kind=${kind}`, {
      headers: { 'X-Room-Chat-Token': chatToken },
    });
  }

  getRoomDriveDocument(roomId: string, chatToken: string, itemId: string) {
    return this.request<{
      id: string;
      name: string;
      filename: string;
      sizeBytes: number;
      content: string;
      updatedAt: number;
    }>(`/api/v1/rooms/${encodeURIComponent(roomId)}/drive/documents/${encodeURIComponent(itemId)}`, {
      headers: { 'X-Room-Chat-Token': chatToken },
    });
  }

  saveRoomDriveDocument(
    roomId: string,
    chatToken: string,
    input: { name: string; kind: 'notepad' | 'whiteboard'; content: string; overwriteItemId?: string },
  ) {
    return this.request<{ document: { id: string; name: string; folderName?: string } }>(
      `/api/v1/rooms/${encodeURIComponent(roomId)}/drive/documents`,
      {
        method: 'POST',
        headers: { 'X-Room-Chat-Token': chatToken },
        body: JSON.stringify(input),
      },
    );
  }

  listRoomAdmissions(orgId: string, roomId: string) {
    return this.request<{ admissions: BusinessRoomAdmission[] }>(`/api/v1/portal/rooms/${roomId}/admissions`, {
      headers: { 'X-Org-Id': orgId },
    });
  }

  decideRoomAdmission(orgId: string, roomId: string, admissionId: string, decision: 'admit' | 'deny') {
    return this.request<{ status: string }>(`/api/v1/portal/rooms/${roomId}/admissions/${admissionId}`, {
      method: 'POST',
      headers: { 'X-Org-Id': orgId },
      body: JSON.stringify({ decision }),
    });
  }

  moderateRoom(orgId: string, roomId: string, input: BusinessRoomModeration) {
    return this.request<{ ok: boolean }>(`/api/v1/portal/rooms/${roomId}/moderation`, {
      method: 'POST',
      headers: { 'X-Org-Id': orgId },
      body: JSON.stringify(input),
    });
  }

  controlRoomCapture(orgId: string, roomId: string, kind: BusinessCaptureKind, action: 'start' | 'stop') {
    return this.request<{ ok: boolean }>(`/api/v1/portal/rooms/${roomId}/capture`, {
      method: 'POST',
      headers: { 'X-Org-Id': orgId },
      body: JSON.stringify({ kind, action }),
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
  let live = false;
  let failures = 0;

  const opened = () => {
    retryMs = 1500;
    if (!live) logDiagnostic('INFO', 'business.realtime', 'Live updates connected', { failedAttempts: failures });
    live = true;
    failures = 0;
    onStatus('connected');
  };

  const events = [
    'branding.updated',
    'room.presence',
    'room.updated',
    'room.admission',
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

    es.addEventListener('connected', opened);
    es.onopen = opened;

    for (const evName of events) {
      es.addEventListener(evName, () => onEvent(evName));
    }

    es.onerror = () => {
      es?.close();
      es = null;
      if (disposed) return;
      failures += 1;
      // The browser never says why; the first failure and every tenth are enough to see how long it lasted.
      if (failures % 10 === 1)
        logDiagnostic('WARN', 'business.realtime', 'Live updates interrupted', { wasLive: live, failures });
      live = false;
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
