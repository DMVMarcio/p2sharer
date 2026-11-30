import { useEffect, useRef, useState } from 'react';
import { getRoomApp } from './registry.ts';
import type { RoomAppInstance } from './types.ts';

/** How long a joined app must stay out of every visible slot before its view unmounts. */
export const ROOM_APP_HIBERNATE_AFTER_MS = 30_000;

/**
 * Returns the instances whose views can be unmounted because no slot shows them (for
 * example, hidden by a stream filter). Only kinds whose shared state lives in their room
 * model opt in; media apps stay mounted so playback and audio continue. The delay keeps
 * brief layout transitions and first measurement from remounting views.
 */
export function useHibernatedRoomApps(
  instances: RoomAppInstance[],
  visibleIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const [hibernated, setHibernated] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const candidates = instances
    .filter((instance) => getRoomApp(instance.kind)?.hibernateWhenHidden && !visibleIds.has(instance.id))
    .map((instance) => instance.id);
  const candidateKey = candidates.join('\n');

  useEffect(() => {
    const hidden = new Set(candidateKey ? candidateKey.split('\n') : []);
    for (const [id, timer] of timers.current) {
      if (hidden.has(id)) continue;
      clearTimeout(timer);
      timers.current.delete(id);
    }
    for (const id of hidden) {
      if (timers.current.has(id)) continue;
      timers.current.set(
        id,
        setTimeout(() => {
          setHibernated((current) => new Set(current).add(id));
        }, ROOM_APP_HIBERNATE_AFTER_MS),
      );
    }
    setHibernated((current) => {
      const next = new Set([...current].filter((id) => hidden.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [candidateKey]);

  useEffect(
    () => () => {
      timers.current.forEach(clearTimeout);
      timers.current.clear();
    },
    [],
  );

  return hibernated;
}
