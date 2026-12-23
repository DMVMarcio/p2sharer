import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BusinessApiError,
  type BusinessDesktopClient,
  type BusinessRoomJoinResult,
} from '../../../services/business_workspace';
import { roomErrorMessage } from './room_error_message';

// Slow enough for several guests behind one office address to stay under the server's rate limit.
const ADMISSION_POLL_MS = 4000;

export interface RoomEntryRequest {
  code: string;
  title: string;
  joinUrl: string;
  participantName: string;
  password?: string;
}

export interface JoinedBusinessRoom extends BusinessRoomJoinResult {
  session: NonNullable<BusinessRoomJoinResult['session']>;
}

export type RoomEntryStep =
  | { kind: 'idle' }
  | { kind: 'joining'; request: RoomEntryRequest }
  | { kind: 'password'; request: RoomEntryRequest; busy: boolean }
  | { kind: 'notice'; request: RoomEntryRequest; recorded: boolean; transcribed: boolean }
  | { kind: 'waiting'; request: RoomEntryRequest };

const IDLE: RoomEntryStep = { kind: 'idle' };

/** Walks a person from choosing a room to holding a media session: consent, password and waiting room. */
export function useBusinessRoomEntry(
  client: BusinessDesktopClient,
  orgSlug: string,
  onJoined: (room: JoinedBusinessRoom, request: RoomEntryRequest) => void,
  onError: (message: string) => void,
) {
  const [step, setStep] = useState<RoomEntryStep>(IDLE);
  const attempt = useRef(0);
  const admissionTokens = useRef(new Map<string, string>());
  const callbacks = useRef({ onJoined, onError });
  callbacks.current = { onJoined, onError };

  useEffect(
    () => () => {
      attempt.current += 1;
    },
    [],
  );

  const requestSession = useCallback(
    async (request: RoomEntryRequest, id: number) => {
      const { code, participantName, password } = request;
      try {
        const result = await client.joinRoomSession(orgSlug, code, {
          participantName,
          password,
          admissionToken: admissionTokens.current.get(code),
        });
        if (id !== attempt.current) return;
        if (result.admission) admissionTokens.current.set(code, result.admission.token);
        if (!result.session) return setStep({ kind: 'waiting', request });
        setStep(IDLE);
        callbacks.current.onJoined({ ...result, session: result.session }, request);
      } catch (error) {
        // A refused admission must not lock the guest out of asking again.
        if (error instanceof BusinessApiError && error.code === 'ADMISSION_DENIED')
          admissionTokens.current.delete(code);
        throw error;
      }
    },
    [client, orgSlug],
  );

  const join = useCallback(
    async (request: RoomEntryRequest, id: number) => {
      setStep(request.password ? { kind: 'password', request, busy: true } : { kind: 'joining', request });
      try {
        await requestSession(request, id);
      } catch (error) {
        if (id !== attempt.current) return;
        const wrongPassword = error instanceof BusinessApiError && error.code === 'INVALID_ROOM_PASSWORD';
        setStep(wrongPassword ? { kind: 'password', request, busy: false } : IDLE);
        if (!wrongPassword || request.password) callbacks.current.onError(roomErrorMessage(error));
      }
    },
    [requestSession],
  );

  const enter = useCallback(
    async (chosen: RoomEntryRequest) => {
      const id = ++attempt.current;
      let request = chosen;
      setStep({ kind: 'joining', request });
      try {
        const { room } = await client.getPublicRoomInfo(orgSlug, request.code);
        if (id !== attempt.current) return;
        // Someone typing a code has not seen the room's name yet.
        request = { ...chosen, title: room.title };
        if (room.recorded || room.transcribed) {
          setStep({ kind: 'notice', request, recorded: room.recorded, transcribed: room.transcribed });
          return;
        }
      } catch (error) {
        if (id !== attempt.current) return;
        setStep(IDLE);
        callbacks.current.onError(roomErrorMessage(error));
        return;
      }
      await join(request, id);
    },
    [client, orgSlug, join],
  );

  const cancel = useCallback(() => {
    attempt.current += 1;
    setStep(IDLE);
  }, []);

  useEffect(() => {
    if (step.kind !== 'waiting') return;
    const id = attempt.current;
    const timer = setInterval(() => {
      void requestSession(step.request, id).catch((error) => {
        // Network hiccups and rate limiting are retried; only a definitive answer ends the wait.
        const status = error instanceof BusinessApiError ? error.status : 0;
        if (id !== attempt.current || status < 400 || status >= 500 || status === 429) return;
        cancel();
        callbacks.current.onError(roomErrorMessage(error));
      });
    }, ADMISSION_POLL_MS);
    return () => clearInterval(timer);
  }, [step, requestSession, cancel]);

  return {
    step,
    joiningCode: step.kind === 'idle' ? null : step.request.code,
    enter,
    /** Continues past the recording notice or with the password the person typed. */
    confirm: (password?: string) => {
      if (step.kind === 'idle') return;
      void join({ ...step.request, password: password ?? step.request.password }, ++attempt.current);
    },
    cancel,
  };
}
