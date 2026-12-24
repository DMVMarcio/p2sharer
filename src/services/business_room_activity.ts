import { chatMessagePreview, shouldPlayChatSound } from '../core/chat/chat_notifications.ts';
import { participantColor } from '../core/profile/participant_color.ts';
import { stateStore } from '../core/state_store.ts';
import type { ActivityPerson } from '../core/ui/activity_groups.ts';
import { soundEffects } from '../ui/sound_effects.ts';
import type { BusinessChatMessage, BusinessParticipant } from './business_media_transport.ts';
import { roomNotifications } from './room_notifications.ts';

type Presence = Pick<BusinessParticipant, 'identity' | 'name' | 'isLocal' | 'screenEnabled'>;

/** The server sends no photos, so notices carry the color the room shows this person with. */
function toPerson({ identity, name }: Pick<Presence, 'identity' | 'name'>): ActivityPerson {
  return { id: identity, name, color: participantColor(identity) };
}

/**
 * Plays the room cues and raises the activity notices of one stay in a workspace room, by
 * comparing who was there (and transmitting) with who is there now.
 */
export class BusinessRoomActivity {
  private present: Map<string, Presence> | null = null;
  private readonly received = new Set<string>();

  /** Takes the people in the room while the connection is stable; the first call is the entry. */
  public update(participants: Presence[]): void {
    const before = this.present;
    this.present = new Map(participants.map((participant) => [participant.identity, participant]));
    if (!before) {
      roomNotifications.clear();
      soundEffects.playUserJoin();
      return;
    }
    for (const person of before.values()) {
      if (this.present.has(person.identity) || person.isLocal) continue;
      soundEffects.playUserLeave();
      roomNotifications.left(toPerson(person));
    }
    for (const person of participants) {
      const known = before.get(person.identity);
      if (!known && !person.isLocal) {
        soundEffects.playUserJoin();
        roomNotifications.joined(toPerson(person), false);
      }
      const wasSharing = known?.screenEnabled ?? false;
      if (person.screenEnabled === wasSharing) continue;
      if (person.screenEnabled) {
        soundEffects.playScreenShareStart();
        if (!person.isLocal) roomNotifications.streamStarted(toPerson(person));
      } else {
        soundEffects.playScreenShareStop();
        if (!person.isLocal) roomNotifications.streamStopped(person.identity);
      }
    }
  }

  /** Live messages only; the stored history never comes through here. */
  public message({ id, senderIdentity, senderName, text, isLocal }: BusinessChatMessage): void {
    if (isLocal || this.received.has(id)) return;
    this.received.add(id);
    const chatInUse = document.hasFocus() && !document.hidden;
    if (shouldPlayChatSound(chatInUse, stateStore.isSidebarCollapsed, stateStore.sidebarTab))
      soundEffects.playMessage();
    roomNotifications.message(toPerson({ identity: senderIdentity, name: senderName }), chatMessagePreview({ text }));
  }

  public leave(): void {
    if (!this.present) return;
    this.present = null;
    roomNotifications.clear();
    soundEffects.playUserLeave();
  }
}
