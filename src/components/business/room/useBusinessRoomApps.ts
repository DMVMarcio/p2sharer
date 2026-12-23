import { useEffect, useMemo, useReducer, useRef } from 'react';
import { getRoomApp, listRoomApps } from '../../../apps/registry';
import { roomAppsService } from '../../../apps/room_apps_service';
import type { RoomAppInstance } from '../../../apps/types';
import { stateStore } from '../../../core/state_store';
import { roomService } from '../../../services/room_service';
import { participantColor } from './participant_color';
import { availableAppKinds, withoutUnavailableApps } from './room_app_filter';
import type { useBusinessRoom } from './useBusinessRoom';

/** Runs the shared Room Apps over the workspace room, limited to the apps its owner enabled. */
export function useBusinessRoomApps(room: ReturnType<typeof useBusinessRoom>, enabledApps: string[] | undefined) {
  const { participants, connected, reconnecting, sendAppEvent, onAppEvent } = room;
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const enabledKey = (enabledApps ?? []).join(',');
  const kinds = useMemo(() => availableAppKinds(enabledKey.split(','), listRoomApps()), [enabledKey]);
  const available = kinds.length > 0;
  const selfId = participants.find((participant) => participant.isLocal)?.identity ?? '';
  const active = connected && available && Boolean(selfId);

  const participantsRef = useRef(participants);
  const present = useRef(new Set<string>());

  useEffect(() => roomAppsService.subscribe(refresh), []);

  // Speaking changes arrive several times a second; apps only care about who is here.
  const peopleKey = JSON.stringify(participants.map(({ identity, name, isLocal }) => [identity, name, isLocal]));
  useEffect(() => {
    participantsRef.current = participants;
    const local = participants.find((participant) => participant.isLocal);
    if (!active || !local) return;
    const now = Date.now();
    // Room Apps read people from the same state a regular room fills in.
    roomService.peers = participants
      .filter((participant) => !participant.isLocal)
      .map(({ identity, name }) => ({ id: identity, username: name, connectionState: 'connected', joinedAt: now }));
    stateStore.set((state) => {
      state.username = local.name;
      state.roomSlots = participants.map(({ identity, name, isLocal }) => ({
        peerId: identity,
        senderName: name,
        stream: null,
        isStreaming: false,
        isLocal,
        color: participantColor(identity),
      }));
    });
    const next = new Set(participants.map(({ identity }) => identity));
    for (const id of present.current) if (!next.has(id)) roomAppsService.forgetPeer(id);
    present.current = next;
  }, [peopleKey, active]);

  useEffect(() => {
    if (!active) return;
    const previousName = stateStore.username;
    roomAppsService.attach(
      (event, target) => sendAppEvent(event, target),
      selfId,
      undefined,
      undefined,
      () => ({ iceServers: [], iceTransportPolicy: 'relay' }),
      (actor) => participantsRef.current.some(({ identity, canModerate }) => identity === actor && canModerate),
    );
    const stopListening = onAppEvent((event, actor) =>
      roomAppsService.receive(withoutUnavailableApps(event, kinds), actor),
    );
    return () => {
      stopListening();
      roomAppsService.reset();
      present.current = new Set();
      roomService.peers = [];
      stateStore.set((state) => {
        state.username = previousName;
        state.roomSlots = [];
        state.layoutMode = 'grid';
        state.pinnedPeerId = null;
      });
    };
  }, [active, selfId, kinds, sendAppEvent, onAppEvent]);

  useEffect(() => {
    if (active && !reconnecting) roomAppsService.requestSync();
  }, [active, reconnecting]);

  const instances: RoomAppInstance[] = active
    ? roomAppsService.getInstances().filter((instance) => getRoomApp(instance.kind))
    : [];
  return { available, kinds, instances };
}
