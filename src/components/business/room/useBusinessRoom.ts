import { useCallback, useEffect, useRef, useState } from 'react';
import { logDiagnostic } from '../../../core/logger';
import { t } from '../../../i18n';
import type { CustomScreenPickerPayload } from '../../../hooks/media/useScreenPicker';
import { showToast } from '../../../hooks/useToast';
import {
  BusinessMediaTransport,
  type BusinessCaptureState,
  type BusinessChatMessage,
  type BusinessDisconnectCause,
  type BusinessParticipant,
} from '../../../services/business_media_transport';
import { BusinessRoomActivity } from '../../../services/business_room_activity';
import type { BusinessDesktopClient } from '../../../services/business_workspace';
import { soundEffects } from '../../../ui/sound_effects';
import { startBusinessNativeCapture } from './business_native_capture';

type AppEventListener = (event: unknown, sender: string) => void;

export type BusinessRoomDevice = 'mic' | 'camera' | 'screen';

interface BusinessRoomGrant {
  endpointUrl: string;
  token: string;
  maxVideoBitrateKbps?: number;
  chat?: {
    client: BusinessDesktopClient;
    roomId: string;
    chatToken?: string;
    identity?: string;
  };
}

/** Owns the media connection for as long as the room is on screen. */
export function useBusinessRoom(
  { endpointUrl, token, maxVideoBitrateKbps, chat }: BusinessRoomGrant,
  onExit: (cause: BusinessDisconnectCause) => void,
) {
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [participants, setParticipants] = useState<BusinessParticipant[]>([]);
  const [messages, setMessages] = useState<BusinessChatMessage[]>([]);
  const [capture, setCapture] = useState<BusinessCaptureState>({ recording: false, transcription: false });
  const [deafened, setDeafenedState] = useState(false);
  const [inputDeviceId, setInputDeviceId] = useState('default');
  const [outputDeviceId, setOutputDeviceId] = useState('default');
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  const transportRef = useRef<BusinessMediaTransport | null>(null);
  const appListenerRef = useRef<AppEventListener | null>(null);
  // Kept out of the effect: a new callback identity must never restart the call.
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  const chatRef = useRef(chat);
  chatRef.current = chat;

  useEffect(() => {
    let disposed = false;
    const whileActive =
      <T extends unknown[]>(run: (...args: T) => void) =>
      (...args: T) => {
        if (!disposed) run(...args);
      };
    const activity = new BusinessRoomActivity();
    const transport = new BusinessMediaTransport(
      {
        onParticipantsChanged: whileActive(setParticipants),
        onPresenceSettled: whileActive((people) => activity.update(people)),
        onChatMessage: whileActive((message) => {
          activity.message(message);
          setMessages((previous) =>
            previous.some((existing) => existing.id === message.id) ? previous : [...previous, message],
          );
        }),
        onAppEvent: whileActive((event, sender) => appListenerRef.current?.(event, sender)),
        onCaptureChanged: whileActive(setCapture),
        onReconnecting: whileActive(setReconnecting),
        onDisconnected: whileActive((cause) => {
          disposed = true;
          onExitRef.current(cause);
        }),
      },
      maxVideoBitrateKbps,
    );
    transportRef.current = transport;
    transport
      .connect(endpointUrl, token)
      .then(
        whileActive(() => {
          setConnected(true);
          const chatCtx = chatRef.current;
          if (chatCtx?.chatToken) {
            void chatCtx.client
              .listRoomMessages(chatCtx.roomId, chatCtx.chatToken)
              .then(({ messages: history }) => {
                if (disposed) return;
                const mapped: BusinessChatMessage[] = history.map((m) => ({
                  id: m.id,
                  senderIdentity: m.senderIdentity,
                  senderName: m.senderName,
                  isLocal: Boolean(chatCtx.identity && m.senderIdentity === chatCtx.identity),
                  text: m.body,
                  sentAt: Date.parse(m.createdAt) || Date.now(),
                }));
                setMessages((prev) => {
                  const seen = new Set(mapped.map((m) => m.id));
                  return [...mapped, ...prev.filter((m) => !seen.has(m.id))];
                });
              })
              .catch(() => {});
          }
        }),
      )
      .catch(
        whileActive(() => {
          disposed = true;
          onExitRef.current('lost');
        }),
      );
    return () => {
      disposed = true;
      transportRef.current = null;
      activity.leave();
      void transport.disconnect();
    };
  }, [endpointUrl, token, maxVideoBitrateKbps]);

  const toggleDevice = useCallback(async (device: BusinessRoomDevice, enabled: boolean) => {
    const transport = transportRef.current;
    if (!transport) return;
    try {
      if (device === 'mic') {
        const undeafening = enabled && transport.getDeafened();
        if (undeafening) setDeafenedState(false);
        await transport.setMicrophoneEnabled(enabled);
        if (undeafening) soundEffects.playVoiceUndeafen();
        else if (enabled) soundEffects.playVoiceUnmute();
        else soundEffects.playVoiceMute();
      } else if (device === 'camera') {
        await transport.setCameraEnabled(enabled);
      } else {
        await transport.setScreenShareEnabled(enabled);
      }
    } catch (error) {
      // Closing the screen picker is a choice, not a failure.
      if (device === 'screen' && error instanceof Error && error.name === 'NotAllowedError') return;
      logDiagnostic('ERROR', 'business.media', 'Could not switch a device', { device, enabled, error });
      showToast(t('business.room.deviceError'), 4000, 'error');
    }
  }, []);

  const toggleDeafened = useCallback(() => {
    const transport = transportRef.current;
    if (!transport) return;
    const next = !transport.getDeafened();
    transport.setDeafened(next);
    setDeafenedState(next);
    if (next) soundEffects.playVoiceDeafen();
    else soundEffects.playVoiceUndeafen();
  }, []);

  const switchAudioInput = useCallback(async (deviceId: string) => {
    setInputDeviceId(deviceId);
    try {
      await transportRef.current?.switchAudioInput(deviceId);
    } catch (error) {
      logDiagnostic('WARN', 'business.media', 'Could not change the microphone', { error });
      showToast(t('business.room.deviceError'), 3500, 'error');
    }
  }, []);

  const switchAudioOutput = useCallback(async (deviceId: string) => {
    setOutputDeviceId(deviceId);
    try {
      await transportRef.current?.switchAudioOutput(deviceId);
    } catch (error) {
      logDiagnostic('WARN', 'business.media', 'Could not change the audio output', { error });
      showToast(t('business.room.deviceError'), 3500, 'error');
    }
  }, []);

  const setParticipantVolume = useCallback((identity: string, volume: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(volume)));
    setVolumes((prev) => ({ ...prev, [identity]: clamped }));
    transportRef.current?.setParticipantVolume(identity, clamped);
  }, []);

  const startNativeCapture = useCallback(async (payload: CustomScreenPickerPayload) => {
    const transport = transportRef.current;
    if (!transport) return;
    await startBusinessNativeCapture(transport, payload);
  }, []);

  const sendChat = useCallback(async (text: string) => {
    try {
      const id = await transportRef.current?.sendChat(text);
      const chatCtx = chatRef.current;
      if (chatCtx?.chatToken) {
        void chatCtx.client.postRoomMessage(chatCtx.roomId, chatCtx.chatToken, { id, body: text }).catch(() => {});
      }
      return true;
    } catch (error) {
      logDiagnostic('WARN', 'business.room', 'Could not send a chat message', { error });
      showToast(t('business.room.actionFailed'), 3500, 'error');
      return false;
    }
  }, []);

  const sendAppEvent = useCallback(async (event: unknown, target?: string) => {
    await transportRef.current?.sendAppEvent(event, target);
  }, []);

  const onAppEvent = useCallback((listener: AppEventListener) => {
    appListenerRef.current = listener;
    return () => {
      appListenerRef.current = null;
    };
  }, []);

  return {
    connected,
    reconnecting,
    participants,
    messages,
    capture,
    deafened,
    inputDeviceId,
    outputDeviceId,
    volumes,
    toggleDevice,
    toggleDeafened,
    switchAudioInput,
    switchAudioOutput,
    setParticipantVolume,
    startNativeCapture,
    sendChat,
    sendAppEvent,
    onAppEvent,
  };
}
