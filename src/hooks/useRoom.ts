import type { RoomBannerImage } from '../core/room/room_banner_image';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { roomService } from '../services/room_service';
import { stateStore } from '../core/state_store';

/**
 * Room state exposed by `useRoom`, read live from the state store and the room service. Each
 * consumer re-renders only when a field it read during its last render changed: the service
 * notifies for any room change (chat, voice, transfers, remote control...), and re-rendering all
 * of its ~36 consumers for each one redrew the whole app. Fields must be replaced, not mutated
 * in place, for a change to be seen.
 */
const ROOM_FIELDS = {
  roomSlots: () => stateStore.roomSlots,
  layoutMode: () => stateStore.layoutMode,
  pinnedPeerId: () => stateStore.pinnedPeerId,
  isSharingScreen: () => stateStore.isSharingScreen,
  currentRoomCode: () => stateStore.currentRoomCode,
  currentRoomInvite: () => stateStore.currentRoomInvite,
  currentRoomName: () => stateStore.currentRoomName,
  currentRoomPassword: () => stateStore.currentRoomPassword,
  isCreator: () => stateStore.isCreator,
  username: () => stateStore.username,
  isSidebarCollapsed: () => stateStore.isSidebarCollapsed,
  sidebarTab: () => stateStore.sidebarTab,
  unreadChatMessages: () => stateStore.unreadChatMessages,
  isSpotlightTrayCollapsed: () => stateStore.isSpotlightTrayCollapsed,
  streamFilter: () => stateStore.streamFilter,
  isInRoom: () => stateStore.roomSlots.length > 0 && Boolean(stateStore.currentRoomCode),
  chatMessages: () => roomService.chat.chatMessages,
  fileRequests: () => roomService.chat.fileRequests,
  fileProgress: () => roomService.chat.fileProgress,
  localFilePreviews: () => roomService.chat.localFilePreviews,
  imagePreviews: () => roomService.chat.imagePreviews,
  savedDownloads: () => roomService.chat.savedDownloads,
  peers: () => roomService.peers,
  roomStatusText: () => roomService.roomStatusText,
  connectingOverlay: () => roomService.connectingOverlay,
  joinOutcome: () => roomService.joinOutcome,
  joinError: () => roomService.joinError,
  joinDialogRevision: () => roomService.joinDialogRevision,
  isRoomHost: () => roomService.isRoomHost(),
  isRoomAdmin: () => roomService.isRoomAdmin(),
  isWaitingForAdmission: () => roomService.isWaitingForAdmission(),
  isAdmitterOnline: () => roomService.isAdmitterOnline(),
  remoteControlRequests: () => roomService.remoteControl.remoteControlRequests,
  remoteControlElevationRequests: () => roomService.remoteControl.remoteControlElevationRequests,
  remoteControllers: () => roomService.remoteControl.remoteControllers,
  remoteControlHostBusy: () => roomService.remoteControl.remoteControlHostBusy,
  remoteControlHostPriorityEnabled: () => roomService.remoteControl.remoteControlHostPriorityEnabled,
  remoteControlElevationBlocked: () => roomService.remoteControl.remoteControlElevationBlocked,
  remoteControlElevationReady: () => roomService.remoteControl.remoteControlElevationReady,
  remoteControlGamepadDriverAvailable: () => roomService.remoteControl.remoteControlGamepadDriverAvailable,
  remoteControlGamepadDriverInstallStage: () => roomService.remoteControl.remoteControlGamepadDriverInstallStage,
  remoteControlGamepadDriverNeedsReboot: () => roomService.remoteControl.remoteControlGamepadDriverNeedsReboot,
  remoteControlVirtualGamepads: () => roomService.remoteControl.remoteControlVirtualGamepads,
  remoteControlViewerStates: () => roomService.remoteControl.remoteControlViewerStates,
  remoteCursorStates: () => roomService.remoteControl.remoteCursorStates,
  remoteCursorImages: () => roomService.remoteControl.remoteCursorImages,
  selfPeerId: () => roomService.getSelfPeerId(),
  inVoice: () => roomService.voice.inVoice,
  voiceMicMuted: () => roomService.voice.voiceMicMuted,
  voiceDeafened: () => roomService.voice.voiceDeafened,
  isLocalSpeaking: () => roomService.voice.isLocalSpeaking,
  voiceInputLevelDb: () => roomService.voice.voiceInputLevelDb,
  voiceThresholdDb: () => roomService.voice.voiceThresholdDb,
  voiceMicTestActive: () => roomService.voice.voiceMicTestActive,
  voiceTestGateOpen: () => roomService.voice.voiceTestGateOpen,
  voicePreferences: () => roomService.voice.voicePreferences,
  voicePeers: () => roomService.voice.voicePeers,
};

type RoomFieldKey = keyof typeof ROOM_FIELDS;
type RoomFields = { [K in RoomFieldKey]: ReturnType<(typeof ROOM_FIELDS)[K]> };
const FIELD_KEYS = Object.keys(ROOM_FIELDS) as RoomFieldKey[];

function readRoomFields(): RoomFields {
  const fields = {} as Record<RoomFieldKey, unknown>;
  for (const key of FIELD_KEYS) fields[key] = ROOM_FIELDS[key]();
  return fields as RoomFields;
}

/** Re-renders the caller when a field in `read` no longer matches what it rendered. */
function useTrackedRoomFields(): { fields: RoomFields; read: Set<RoomFieldKey> } {
  const [, rerender] = useReducer((tick: number) => tick + 1, 0);
  const read = useRef(new Set<RoomFieldKey>());
  const rendered = useRef<RoomFields | null>(null);
  const fields = readRoomFields();
  rendered.current = fields;
  read.current = new Set();
  useEffect(() => {
    const check = () => {
      const last = rendered.current;
      if (!last) return;
      for (const key of read.current) {
        if (!Object.is(ROOM_FIELDS[key](), last[key])) {
          rerender();
          return;
        }
      }
    };
    const unsubscribeService = roomService.subscribe(check);
    const unsubscribeStore = stateStore.subscribe(check);
    // A change between render and subscription would otherwise wait for the next notification.
    check();
    return () => {
      unsubscribeService();
      unsubscribeStore();
    };
  }, []);
  return { fields, read: read.current };
}

export function useRoom() {
  const { fields, read } = useTrackedRoomFields();

  const joinRoom = useCallback((code: string, pass: string, isCreatorFlag: boolean) => {
    roomService.joinRoom(code, pass, isCreatorFlag);
  }, []);

  const leaveRoom = useCallback(() => {
    roomService.leaveRoom();
  }, []);

  const sendChatMessage = useCallback((text: string, replyToId?: string) => {
    roomService.chat.sendChatMessage(text, replyToId);
  }, []);

  const editChatMessage = useCallback((id: string, text: string) => roomService.chat.editChatMessage(id, text), []);
  const deleteChatMessage = useCallback((id: string) => roomService.chat.deleteChatMessage(id), []);

  const updateRoomPassword = useCallback((newPassword: string) => {
    return roomService.updateRoomPassword(newPassword);
  }, []);
  const updateRoomName = useCallback((name: string) => roomService.updateRoomName(name), []);
  const updateRoomBanner = useCallback((image: RoomBannerImage | null) => roomService.updateRoomBanner(image), []);
  const transferOwnership = useCallback((peerId: string) => roomService.transferOwnership(peerId), []);
  const setAdministrator = useCallback(
    (peerId: string, enabled: boolean) => roomService.setAdministrator(peerId, enabled),
    [],
  );
  const kickPeer = useCallback((peerId: string) => roomService.kickPeer(peerId), []);

  const requestStream = useCallback((peerId: string) => {
    roomService.watching.requestStream(peerId);
  }, []);

  const stopWatchingStream = useCallback((peerId: string) => {
    roomService.watching.stopWatchingStream(peerId);
  }, []);

  const stopScreenSharing = useCallback(() => {
    roomService.capture.stopScreenSharing();
  }, []);

  const focusCard = useCallback((id: string) => stateStore.set((s) => s.focusCard(id)), []);

  const togglePin = useCallback((peerId: string) => {
    stateStore.set((s) => {
      if (s.layoutMode === 'grid') {
        s.focusCard(peerId);
      } else {
        if (s.pinnedPeerId === peerId) {
          s.layoutMode = 'grid';
          s.pinnedPeerId = null;
        } else {
          s.pinnedPeerId = peerId;
        }
      }
    });
  }, []);

  const toggleSidebar = useCallback(() => {
    stateStore.set((s) => {
      s.isSidebarCollapsed = !s.isSidebarCollapsed;
      if (!s.isSidebarCollapsed && s.sidebarTab === 'chat') s.unreadChatMessages = 0;
    });
  }, []);

  const returnToGrid = useCallback(() => {
    stateStore.set((state) => {
      state.layoutMode = 'grid';
      state.pinnedPeerId = null;
    });
  }, []);

  const toggleSpotlightTray = useCallback(() => {
    stateStore.set((s) => {
      s.isSpotlightTrayCollapsed = !s.isSpotlightTrayCollapsed;
    });
  }, []);

  const setStreamFilter = useCallback((filter: import('../core/types').StreamFilterMode) => {
    stateStore.set((s) => {
      s.streamFilter = filter;
    });
  }, []);

  const actions = {
    // Actions
    joinVoice: roomService.voice.joinVoice.bind(roomService.voice),
    leaveVoice: roomService.voice.leaveVoice.bind(roomService.voice),
    toggleVoiceMute: roomService.voice.toggleVoiceMute.bind(roomService.voice),
    toggleVoiceDeafen: roomService.voice.toggleVoiceDeafen.bind(roomService.voice),
    applyVoicePreferences: roomService.voice.applyVoicePreferences.bind(roomService.voice),
    setPeerVoiceVolume: roomService.voice.setPeerVoiceVolume.bind(roomService.voice),
    getPeerVoiceVolume: roomService.voice.getPeerVoiceVolume.bind(roomService.voice),
    joinRoom,
    leaveRoom,
    sendChatMessage,
    offerFile: roomService.chat.offerFile.bind(roomService.chat),
    requestFile: roomService.chat.requestFile.bind(roomService.chat),
    requestFilePreview: roomService.chat.requestFilePreview.bind(roomService.chat),
    dismissFileProgress: roomService.chat.dismissFileProgress.bind(roomService.chat),
    revealSavedFile: roomService.chat.revealSavedFile.bind(roomService.chat),
    answerFileRequest: roomService.chat.answerFileRequest.bind(roomService.chat),
    cancelFileTransfer: roomService.chat.cancelFileTransfer.bind(roomService.chat),
    answerRemoteControlRequest: roomService.remoteControl.answerRemoteControlRequest.bind(roomService.remoteControl),
    answerRemoteControlElevation: roomService.remoteControl.answerRemoteControlElevation.bind(
      roomService.remoteControl,
    ),
    setRemoteControllerPermissions: roomService.remoteControl.setRemoteControllerPermissions.bind(
      roomService.remoteControl,
    ),
    setRemoteControllerAdminPermission: roomService.remoteControl.setRemoteControllerAdminPermission.bind(
      roomService.remoteControl,
    ),
    revokeRemoteController: roomService.remoteControl.revokeRemoteController.bind(roomService.remoteControl),
    requestRemoteControlElevation: roomService.remoteControl.requestRemoteControlElevation.bind(
      roomService.remoteControl,
    ),
    cancelRemoteControlElevation: roomService.remoteControl.cancelRemoteControlElevation.bind(
      roomService.remoteControl,
    ),
    setRemoteControlHostPriorityEnabled: roomService.remoteControl.setRemoteControlHostPriorityEnabled.bind(
      roomService.remoteControl,
    ),
    recheckRemoteControlGamepadDriver: roomService.remoteControl.recheckRemoteControlGamepadDriver.bind(
      roomService.remoteControl,
    ),
    installRemoteControlGamepadDriver: roomService.remoteControl.installRemoteControlGamepadDriver.bind(
      roomService.remoteControl,
    ),
    reorderRemoteControlGamepads: roomService.remoteControl.reorderRemoteControlGamepads.bind(
      roomService.remoteControl,
    ),
    disconnectRemoteControlGamepad: roomService.remoteControl.disconnectRemoteControlGamepad.bind(
      roomService.remoteControl,
    ),
    toggleRemoteControlRequest: roomService.remoteControl.toggleRemoteControlRequest.bind(roomService.remoteControl),
    stopRemoteControlViewer: roomService.remoteControl.stopRemoteControlViewer.bind(roomService.remoteControl),
    editChatMessage,
    deleteChatMessage,
    updateRoomPassword,
    updateRoomName,
    updateRoomBanner,
    transferOwnership,
    setAdministrator,
    kickPeer,
    requestStream,
    stopWatchingStream,
    stopScreenSharing,
    togglePin,
    focusCard,
    returnToGrid,
    toggleSidebar,
    toggleSpotlightTray,
    setStreamFilter,
    getPeerPing: (peerId: string) => roomService.getPeerPing(peerId),
    hideConnecting: () => roomService.hideConnecting(),
  };

  const value = { ...fields, ...actions };
  // Record which fields this render reads (consumers destructure during render).
  return new Proxy(value, {
    get(target, key, receiver) {
      if (typeof key === 'string' && key in ROOM_FIELDS) read.add(key as RoomFieldKey);
      return Reflect.get(target, key, receiver);
    },
  });
}
