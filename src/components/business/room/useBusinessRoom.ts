import { useCallback, useEffect, useRef, useState } from 'react';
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
import { startBusinessNativeCapture } from './business_native_capture';

type AppEventListener = (event: unknown, sender: string) => void;

export type BusinessRoomDevice = 'mic' | 'camera' | 'screen';

interface BusinessRoomGrant {
  endpointUrl: string;
  token: string;
  maxVideoBitrateKbps?: number;
}

/** Owns the media connection for as long as the room is on screen. */
export function useBusinessRoom(
  { endpointUrl, token, maxVideoBitrateKbps }: BusinessRoomGrant,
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

  useEffect(() => {
    let disposed = false;
    const whileActive =
      <T extends unknown[]>(run: (...args: T) => void) =>
      (...args: T) => {
        if (!disposed) run(...args);
      };
    const transport = new BusinessMediaTransport(
      {
        onParticipantsChanged: whileActive(setParticipants),
        onChatMessage: whileActive((message) => setMessages((previous) => [...previous, message])),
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
      .then(whileActive(() => setConnected(true)))
      .catch(
        whileActive(() => {
          disposed = true;
          onExitRef.current('lost');
        }),
      );
    return () => {
      disposed = true;
      transportRef.current = null;
      void transport.disconnect();
    };
  }, [endpointUrl, token, maxVideoBitrateKbps]);

  const toggleDevice = useCallback(async (device: BusinessRoomDevice, enabled: boolean) => {
    const transport = transportRef.current;
    if (!transport) return;
    try {
      if (device === 'mic') {
        if (enabled && transport.getDeafened()) setDeafenedState(false);
        await transport.setMicrophoneEnabled(enabled);
      } else if (device === 'camera') {
        await transport.setCameraEnabled(enabled);
      } else {
        await transport.setScreenShareEnabled(enabled);
      }
    } catch (error) {
      // Closing the screen picker is a choice, not a failure.
      if (device === 'screen' && error instanceof Error && error.name === 'NotAllowedError') return;
      showToast(t('business.room.deviceError'), 4000, 'error');
    }
  }, []);

  const toggleDeafened = useCallback(() => {
    const transport = transportRef.current;
    if (!transport) return;
    const next = !transport.getDeafened();
    transport.setDeafened(next);
    setDeafenedState(next);
  }, []);

  const switchAudioInput = useCallback(async (deviceId: string) => {
    setInputDeviceId(deviceId);
    try {
      await transportRef.current?.switchAudioInput(deviceId);
    } catch {
      showToast(t('business.room.deviceError'), 3500, 'error');
    }
  }, []);

  const switchAudioOutput = useCallback(async (deviceId: string) => {
    setOutputDeviceId(deviceId);
    try {
      await transportRef.current?.switchAudioOutput(deviceId);
    } catch {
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
      await transportRef.current?.sendChat(text);
      return true;
    } catch {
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
