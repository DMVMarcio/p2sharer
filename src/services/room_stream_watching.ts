import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { RoomSlotInfo } from '../core/types.ts';
import type { RoomRemoteControl } from './room_remote_control.ts';
import type { RoomStreamPointers } from './room_stream_pointers.ts';
import { reconcilePinnedRoomSlot, streamOwner } from '../core/media/media_streams.ts';
import { audioContextManager } from '../audio/audio_context_manager.ts';
import { stateStore } from '../core/state_store.ts';
import { pipService } from './pip_service.ts';

/** What stream watching needs from the room service. */
export interface RoomStreamWatchingHost {
  readonly roomManager: GroupRoomManager | null;
  readonly remoteControl: RoomRemoteControl;
  readonly pointers: RoomStreamPointers;
  /** Tells room consumers that watch state changed. */
  notify(): void;
}

/**
 * Which remote streams we watch: watching and stopping, spotlight overlays, reconciling
 * subscriptions with each slot update, and resuming a stream that dropped for a few seconds.
 */
export class RoomStreamWatching {
  /** Watched streams that disappeared recently, so a brief reconnect resumes watching. */
  private reconnectWatchMemory = new Map<string, { ownerPeerId: string; mediaKind?: string; expiresAt: number }>();
  private readonly host: RoomStreamWatchingHost;

  constructor(host: RoomStreamWatchingHost) {
    this.host = host;
  }

  public requestStream(peerId: string): void {
    stateStore.set((s) => {
      s.subscribedStreams.add(peerId);
    });
    if (this.host.roomManager) {
      this.host.roomManager.requestStream(peerId);
    }
    this.host.notify();
  }

  public stopWatchingStream(peerId: string): void {
    this.reconnectWatchMemory.delete(peerId);
    this.host.remoteControl.stopRemoteControlViewer(peerId);
    if (this.host.remoteControl.remoteCursorStates[peerId]) {
      const nextCursors = { ...this.host.remoteControl.remoteCursorStates };
      delete nextCursors[peerId];
      this.host.remoteControl.remoteCursorStates = nextCursors;
    }
    this.host.pointers.publishPointerView(peerId, { kind: 'state', sentAt: Date.now(), visuals: [] });
    audioContextManager.detachPeerAudio(peerId);
    stateStore.set((s) => {
      s.subscribedStreams.delete(peerId);
      for (const target of Object.keys(s.streamOverlays))
        s.streamOverlays[target] = s.streamOverlays[target].filter((key) => key !== peerId);
      for (const slot of s.roomSlots)
        if (slot.mediaKind === 'screen') {
          s.dismissedAutoOverlays[slot.peerId] = [
            ...new Set([...(s.dismissedAutoOverlays[slot.peerId] || []), peerId]),
          ];
        }
    });
    if (this.host.roomManager) {
      this.host.roomManager.stopWatching(peerId);
    }
    this.host.notify();
  }

  public overlayStream(key: string) {
    const target = stateStore.pinnedPeerId || stateStore.roomSlots[0]?.peerId;
    if (stateStore.layoutMode !== 'spotlight' || !target || target === key) return;
    if (!stateStore.roomSlots.find((slot) => slot.peerId === target)?.isStreaming) return;
    if (!stateStore.roomSlots.find((slot) => slot.peerId === key)?.isLocal) this.requestStream(key);
    stateStore.set((state) => {
      state.streamOverlays = {
        ...state.streamOverlays,
        [target]: [...new Set([...(state.streamOverlays[target] || []), key])],
      };
    });
  }

  public removeOverlay(target: string, key: string) {
    stateStore.set((state) => {
      state.streamOverlays = {
        ...state.streamOverlays,
        [target]: (state.streamOverlays[target] || []).filter((id) => id !== key),
      };
      state.dismissedAutoOverlays = {
        ...state.dismissedAutoOverlays,
        [target]: [...new Set([...(state.dismissedAutoOverlays[target] || []), key])],
      };
    });
  }

  /** Applies a new slot list: drops streams that disappeared (remembering them briefly), resumes remembered ones. */
  public receiveSlots(manager: GroupRoomManager, slots: RoomSlotInfo[]): void {
    const now = Date.now();
    const currentKeys = new Set(slots.map((slot) => slot.peerId));
    const previousSlots = stateStore.roomSlots;
    for (const key of stateStore.subscribedStreams) {
      if (!currentKeys.has(key)) {
        audioContextManager.detachPeerAudio(key);
        const prevSlot = previousSlots.find((slot) => slot.peerId === key);
        if (prevSlot && !prevSlot.isLocal) {
          const ownerPeerId = prevSlot.ownerPeerId ?? streamOwner(prevSlot.peerId);
          // Remember active watch selection briefly so a transient WebRTC hiccup
          // auto-resumes watching when the peer reconnects seconds later.
          if (!slots.some((slot) => !slot.isLocal && (slot.ownerPeerId ?? streamOwner(slot.peerId)) === ownerPeerId)) {
            this.reconnectWatchMemory.set(key, {
              ownerPeerId,
              mediaKind: prevSlot.mediaKind,
              expiresAt: now + 15_000,
            });
          }
        }
      }
    }
    for (const [memKey, mem] of this.reconnectWatchMemory) {
      if (mem.expiresAt <= now) this.reconnectWatchMemory.delete(memKey);
    }
    const restoredWatchKeys: string[] = [];
    for (const key of stateStore.activePipPeers) if (!currentKeys.has(key)) void pipService.restoreFromPip(key);
    let viewerStatePruned = false;
    const nextViewerStates = { ...this.host.remoteControl.remoteControlViewerStates };
    for (const key of Object.keys(nextViewerStates)) {
      const matching = slots.find((slot) => slot.peerId === key);
      if (!matching || matching.pointerEligible === false || !matching.isStreaming) {
        delete nextViewerStates[key];
        viewerStatePruned = true;
      }
    }
    if (viewerStatePruned) this.host.remoteControl.remoteControlViewerStates = nextViewerStates;
    stateStore.set((s) => {
      s.pinnedPeerId = reconcilePinnedRoomSlot(s.pinnedPeerId, s.roomSlots, slots);
      s.roomSlots = slots;
      s.localPreviewStreams = Object.fromEntries(
        Object.entries(s.localPreviewStreams).filter(([key]) =>
          slots.some((slot) => slot.isLocal && slot.isStreaming && slot.peerId === key),
        ),
      );
      const nextSubscribed = new Set([...s.subscribedStreams].filter((key) => currentKeys.has(key)));
      if (this.reconnectWatchMemory.size > 0) {
        for (const slot of slots) {
          if (slot.isLocal || !slot.isStreaming || nextSubscribed.has(slot.peerId)) continue;
          const ownerPeerId = slot.ownerPeerId ?? streamOwner(slot.peerId);
          let matchedKey: string | null = null;
          if (this.reconnectWatchMemory.has(slot.peerId)) {
            matchedKey = slot.peerId;
          } else {
            for (const [memKey, mem] of this.reconnectWatchMemory) {
              if (mem.ownerPeerId === ownerPeerId && (!mem.mediaKind || mem.mediaKind === slot.mediaKind)) {
                matchedKey = memKey;
                break;
              }
            }
          }
          if (matchedKey) {
            this.reconnectWatchMemory.delete(matchedKey);
            nextSubscribed.add(slot.peerId);
            restoredWatchKeys.push(slot.peerId);
          }
        }
      }
      s.subscribedStreams = nextSubscribed;
      s.streamOverlays = Object.fromEntries(
        Object.entries(s.streamOverlays)
          .filter(([target]) => currentKeys.has(target))
          .map(([target, keys]) => [target, keys.filter((key) => currentKeys.has(key))]),
      );
    });
    for (const key of restoredWatchKeys) {
      manager.watchStream(key);
    }
  }

  /** Forgets a stream that its owner stopped, so it is not resumed. */
  public forgetStream(peerId: string): void {
    const owner = streamOwner(peerId);
    for (const [memKey, mem] of this.reconnectWatchMemory) {
      if (memKey === peerId || mem.ownerPeerId === owner) this.reconnectWatchMemory.delete(memKey);
    }
  }

  public reset(): void {
    this.reconnectWatchMemory.clear();
  }
}
