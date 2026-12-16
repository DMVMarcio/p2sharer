import { t } from '../../i18n/index.ts';
import { useRoom } from '../../hooks/useRoom.ts';

/** Resolves a seat's actor ID to the name and color shown in the room. */
export function useBoardGamePlayers() {
  const { username, peers, roomSlots } = useRoom();
  return (actorId: string | null | undefined, localActor: string) => {
    if (!actorId) return null;
    const isLocal = actorId === localActor;
    const peer = peers.find((entry) => entry.id === actorId);
    const slot = roomSlots.find((entry) => (isLocal ? entry.isLocal : entry.peerId === actorId));
    return {
      id: actorId,
      name: isLocal ? username || t('message.b21e91730d18') : peer?.username || t('message.1e97ddf60a0f'),
      color: slot?.color || 'var(--accent-color)',
      isLocal,
    };
  };
}
