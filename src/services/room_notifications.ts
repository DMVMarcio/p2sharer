import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { chatMessagePreview } from '../core/chat/chat_notifications.ts';
import { renderAvatarPng } from '../core/profile/profile_avatar_png.ts';
import { profileImages } from '../core/profile/profile_image.ts';
import { stateStore } from '../core/state_store.ts';
import type { ChatMessage } from '../core/types.ts';
import {
  ActivityGroups,
  type ActivityGroup,
  type ActivityKind,
  type ActivityPerson,
  type ActivityRemoval,
} from '../core/ui/activity_groups.ts';
import { windowsNotificationsEnabled } from '../core/ui/notification_preferences.ts';
import { showToast, toastManager } from '../hooks/useToast.ts';
import { t } from '../i18n/index.ts';
import { invoke } from '../platform/commands.ts';

const TOAST_MS = 6000;
/** Coming back this soon is a connection hiccup, not a departure worth telling. */
const RETURN_GRACE_MS = 10_000;
/** Arrivals wait for the profile photo to transfer, and departures for a possible return. */
const PRESENCE_DELAY_MS = 1500;
/** An ongoing burst refreshes its Windows notification less and less often. */
const REFRESH_INTERVALS_MS = [4000, 10_000, 30_000];

interface NativeNotice {
  shown: number;
  shownAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

function chatOnScreen(): boolean {
  return !document.hidden && !stateStore.isSidebarCollapsed && stateStore.sidebarTab === 'chat';
}

function openChat(): void {
  stateStore.set((state) => {
    state.isSidebarCollapsed = false;
    state.sidebarTab = 'chat';
    state.unreadChatMessages = 0;
  });
}

function describe({ kind, people, count, preview }: ActivityGroup): { title: string; body: string } {
  const actor = people[people.length - 1].name;
  if (kind === 'message')
    return { title: count > 1 ? t('notice.messageCount', { actor, count }) : actor, body: preview };
  if (kind === 'stream') return { title: '', body: t('notice.streamStart', { actor }) };
  if (count === 1) return { title: '', body: t(kind === 'join' ? 'notice.join' : 'notice.leave', { actor }) };
  return {
    title: t(kind === 'join' ? 'notice.joinCount' : 'notice.leaveCount', { count }),
    body: people.map((person) => person.name).join(', '),
  };
}

/**
 * Tells the user about room activity through in-app toasts and, while the app is out of focus,
 * Windows notifications (people and chat only). Each channel groups bursts on its own, because
 * a toast expires after seconds while a Windows notification stays until the user returns.
 */
export class RoomNotifications {
  private readonly toasts = new ActivityGroups();
  private readonly native = new ActivityGroups();
  private readonly notices = new Map<string, NativeNotice>();
  private readonly departures = new Map<string, number>();
  private listening = false;

  public message(message: ChatMessage): void {
    const person = { id: message.authorId ?? '', name: message.sender };
    const preview = chatMessagePreview(message);
    if (!chatOnScreen()) this.toast('message', person, preview);
    this.notify('message', person, preview);
  }

  /** `existing` peers were already in the room; they only undo a departure notice. */
  public joined(person: ActivityPerson, existing: boolean): void {
    const leftAt = this.departures.get(person.id);
    this.departures.delete(person.id);
    if (leftAt !== undefined && Date.now() - leftAt < RETURN_GRACE_MS) {
      this.settleToast(this.toasts.remove('leave', person.id));
      this.settleNative(this.native.remove('leave', person.id));
      return;
    }
    if (existing) return;
    this.toast('join', person);
    this.notify('join', person);
  }

  public left(person: ActivityPerson): void {
    this.departures.set(person.id, Date.now());
    this.streamStopped(person.id);
    this.toast('leave', person);
    this.notify('leave', person);
  }

  public streamStarted(person: ActivityPerson): void {
    this.toast('stream', person);
  }

  public streamStopped(personId: string): void {
    this.settleToast(this.toasts.remove('stream', personId));
  }

  /** Forgets the room's activity when entering or leaving one. */
  public clear(): void {
    for (const kind of ['message', 'join', 'leave', 'stream'] as const)
      for (const key of this.toasts.keys(kind)) toastManager.removeByKey(key);
    this.toasts.clear();
    this.departures.clear();
    this.clearNative();
  }

  private toast(kind: ActivityKind, person: ActivityPerson, preview = ''): void {
    this.listen();
    // A toast that expired or was dismissed closed its group.
    for (const open of ['message', 'join', 'leave', 'stream'] as const)
      for (const key of this.toasts.keys(open)) if (!toastManager.has(key)) this.toasts.end(key);
    const { group, opposite } = this.toasts.add(kind, person, preview);
    this.settleToast(opposite);
    this.showToast(group);
  }

  private showToast(group: ActivityGroup): void {
    const { title, body } = describe(group);
    showToast(body, TOAST_MS, 'info', {
      dedupeKey: group.key,
      title: title || undefined,
      person: group.people[group.people.length - 1],
      action: group.kind === 'message' ? { label: t('notice.openChat'), onAction: openChat } : undefined,
    });
  }

  private settleToast(removal: ActivityRemoval | null): void {
    if (!removal) return;
    if ('emptied' in removal) toastManager.removeByKey(removal.emptied);
    else if (toastManager.has(removal.reduced.key)) this.showToast(removal.reduced);
  }

  private notify(kind: ActivityKind, person: ActivityPerson, preview = ''): void {
    if (!isTauri() || document.hasFocus() || !windowsNotificationsEnabled()) return;
    this.listen();
    const { group, opposite } = this.native.add(kind, person, preview);
    this.settleNative(opposite);
    this.schedule(group);
  }

  private settleNative(removal: ActivityRemoval | null): void {
    if (!removal) return;
    if ('reduced' in removal) {
      this.schedule(removal.reduced);
      return;
    }
    const notice = this.notices.get(removal.emptied);
    clearTimeout(notice?.timer);
    this.notices.delete(removal.emptied);
    if (notice?.shown) this.send('remove_room_notification', { key: removal.emptied });
  }

  private schedule({ key, kind }: ActivityGroup): void {
    const notice = this.notices.get(key) ?? { shown: 0, shownAt: 0 };
    this.notices.set(key, notice);
    if (notice.timer !== undefined) return;
    const interval = REFRESH_INTERVALS_MS[Math.min(notice.shown, REFRESH_INTERVALS_MS.length) - 1];
    const delay =
      notice.shown === 0
        ? kind === 'message'
          ? 0
          : PRESENCE_DELAY_MS
        : Math.max(0, notice.shownAt + interval - Date.now());
    notice.timer = setTimeout(() => {
      notice.timer = undefined;
      notice.shown++;
      notice.shownAt = Date.now();
      void this.showNative(key, notice);
    }, delay);
  }

  private async showNative(key: string, notice: NativeNotice): Promise<void> {
    const people = this.native.get(key)?.people;
    if (!people) return;
    const person = people[people.length - 1];
    const avatar = await renderAvatarPng(
      person.name,
      profileImages.color(person.id) ?? '#06b6d4',
      profileImages.url(person.id),
    ).catch(() => null);
    // The user may have come back, or the notice been withdrawn, while the photo was drawn.
    const group = this.native.get(key);
    if (!group || this.notices.get(key) !== notice) return;
    const { title, body } = describe(group);
    this.send('show_room_notification', {
      key,
      kind: group.kind,
      title: title || body,
      body: title ? body : '',
      avatar,
    });
  }

  private clearNative(): void {
    const shown = [...this.notices.values()].some((notice) => notice.shown > 0);
    this.notices.forEach((notice) => clearTimeout(notice.timer));
    this.notices.clear();
    this.native.clear();
    if (shown) this.send('clear_room_notifications');
  }

  private send(command: string, args?: Record<string, unknown>): void {
    void invoke(command, args).catch((error) => console.warn('[Notifications] Windows notification failed:', error));
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    window.addEventListener('focus', () => this.clearNative());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.clearNative();
    });
    let onScreen = chatOnScreen();
    stateStore.subscribe(() => {
      const visible = chatOnScreen();
      if (visible && !onScreen) for (const key of this.toasts.keys('message')) toastManager.removeByKey(key);
      onScreen = visible;
    });
    if (isTauri())
      void listen<string>('room-notification-activated', ({ payload }) => {
        if (payload === 'message') openChat();
      }).catch((error) => console.warn('[Notifications] Activation listener failed:', error));
  }
}

export const roomNotifications = new RoomNotifications();
