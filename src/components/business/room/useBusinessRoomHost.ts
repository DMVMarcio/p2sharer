import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../../i18n';
import { showToast } from '../../../hooks/useToast';
import type {
  BusinessCaptureKind,
  BusinessDesktopClient,
  BusinessRoomAdmission,
} from '../../../services/business_workspace';
import { roomErrorMessage } from './room_error_message';

// Realtime covers new arrivals; this only clears guests who closed the app while waiting.
const REFRESH_MS = 15_000;

interface BusinessRoomHostOptions {
  client: BusinessDesktopClient;
  orgId: string;
  roomId: string;
  enabled: boolean;
  /** Changes whenever the server announces movement in a waiting room. */
  admissionRevision: number;
}

/** What a host can do: waiting room, moderation, recording and transcription. */
export function useBusinessRoomHost({ client, orgId, roomId, enabled, admissionRevision }: BusinessRoomHostOptions) {
  const [admissions, setAdmissions] = useState<BusinessRoomAdmission[]>([]);
  const [busyCapture, setBusyCapture] = useState<BusinessCaptureKind | null>(null);
  const announced = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    try {
      const { admissions: next } = await client.listRoomAdmissions(orgId, roomId);
      for (const { id, displayName } of next) {
        if (announced.current.has(id)) continue;
        announced.current.add(id);
        showToast(`${t('business.room.waitingList')}: ${displayName}`, 4500);
      }
      setAdmissions(next);
    } catch {
      // The next event or refresh retries
    }
  }, [client, orgId, roomId]);

  useEffect(() => {
    if (enabled) void refresh();
  }, [enabled, refresh, admissionRevision]);

  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh]);

  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch {
      showToast(t('business.room.actionFailed'), 3500, 'error');
    }
  };

  return {
    admissions,
    busyCapture,
    decide: (id: string, decision: 'admit' | 'deny') =>
      run(async () => {
        await client.decideRoomAdmission(orgId, roomId, id, decision);
        setAdmissions((previous) => previous.filter((admission) => admission.id !== id));
      }),
    mute: (identity: string) => run(() => client.moderateRoom(orgId, roomId, { action: 'mute', identity })),
    remove: (identity: string) => run(() => client.moderateRoom(orgId, roomId, { action: 'remove', identity })),
    end: () => run(() => client.moderateRoom(orgId, roomId, { action: 'end' })),
    setCapture: async (kind: BusinessCaptureKind, action: 'start' | 'stop') => {
      setBusyCapture(kind);
      try {
        await client.controlRoomCapture(orgId, roomId, kind, action);
      } catch (error) {
        showToast(roomErrorMessage(error, 'business.room.errUnavailable'), 4500, 'error');
      } finally {
        setBusyCapture(null);
      }
    },
  };
}
