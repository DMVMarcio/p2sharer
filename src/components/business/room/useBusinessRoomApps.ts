import { useEffect, useMemo, useReducer, useRef } from 'react';
import { getRoomApp, listRoomApps } from '../../../apps/registry';
import { roomAppsService } from '../../../apps/room_apps_service';
import { setCompanyDriveBridge } from '../../../apps/shared/company_drive_bridge';
import type { RoomAppInstance } from '../../../apps/types';
import { stateStore } from '../../../core/state_store';
import type { BusinessDesktopClient } from '../../../services/business_workspace';
import { roomService } from '../../../services/room_service';
import { soundEffects } from '../../../ui/sound_effects';
import { participantColor } from '../../../core/profile/participant_color';
import { availableAppKinds, withoutUnavailableApps } from './room_app_filter';
import type { useBusinessRoom } from './useBusinessRoom';

export interface BusinessAppsPersistence {
  client: BusinessDesktopClient;
  roomId: string;
  chatToken?: string;
}

/** Runs the shared Room Apps over the workspace room, limited to the apps its owner enabled. */
export function useBusinessRoomApps(
  room: ReturnType<typeof useBusinessRoom>,
  enabledApps: string[] | undefined,
  persistence?: BusinessAppsPersistence,
) {
  const { participants, connected, reconnecting, sendAppEvent, onAppEvent } = room;
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const enabledKey = (enabledApps ?? []).join(',');
  const kinds = useMemo(() => availableAppKinds(enabledKey.split(','), listRoomApps()), [enabledKey]);
  const available = kinds.length > 0;
  const selfId = participants.find((participant) => participant.isLocal)?.identity ?? '';
  const active = connected && available && Boolean(selfId);

  const participantsRef = useRef(participants);
  const present = useRef(new Set<string>());
  const persistenceRef = useRef(persistence);
  persistenceRef.current = persistence;
  const hydratedRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return roomAppsService.subscribe(() => {
      refresh();
      const ctx = persistenceRef.current;
      if (!ctx?.chatToken || !hydratedRef.current) return;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        const exported = roomAppsService.exportPersistentState();
        void ctx.client.saveRoomAppsState(ctx.roomId, ctx.chatToken!, exported).catch(() => {});
      }, 2500);
    });
  }, []);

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
      (action) => {
        if (action === 'start') soundEffects.playAppStart();
        else soundEffects.playAppStop();
      },
      () => ({ iceServers: [], iceTransportPolicy: 'relay' }),
      (actor) => participantsRef.current.some(({ identity, canModerate }) => identity === actor && canModerate),
    );
    roomAppsService.setPreserveOnOwnerLeave(true);

    const ctx = persistenceRef.current;
    if (ctx?.chatToken) {
      setCompanyDriveBridge({
        listDocuments: async (kind) =>
          (await ctx.client.listRoomDriveDocuments(ctx.roomId, ctx.chatToken!, kind)).documents,
        getDocument: (itemId) => ctx.client.getRoomDriveDocument(ctx.roomId, ctx.chatToken!, itemId),
        saveDocument: async (input) =>
          (await ctx.client.saveRoomDriveDocument(ctx.roomId, ctx.chatToken!, input)).document,
      });
      void ctx.client
        .getRoomAppsState(ctx.roomId, ctx.chatToken)
        .then((state) => {
          roomAppsService.hydratePersistentState(state.instances, state.snapshots);
        })
        .catch(() => {})
        .finally(() => {
          hydratedRef.current = true;
        });
    } else {
      hydratedRef.current = true;
    }

    const stopListening = onAppEvent((event, actor) =>
      roomAppsService.receive(withoutUnavailableApps(event, kinds), actor),
    );
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      hydratedRef.current = false;
      setCompanyDriveBridge(null);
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
