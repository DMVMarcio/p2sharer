import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { LocalCapture } from './room_capture.ts';
import { StreamPointerReceiver } from './stream_pointer_receiver.ts';
import { streamPointerView } from './stream_pointer_view.ts';
import { generateUserColor } from '../p2p/room_identity.ts';
import { streamOwner } from '../core/media/media_streams.ts';
import {
  validStreamPointer,
  validStreamPointerState,
  type StreamPointerState,
  type StreamPointerPacket,
} from '../core/stream/stream_pointer.ts';
import { stateStore } from '../core/state_store.ts';
import { emitTo } from '@tauri-apps/api/event';
import { isTauri } from '@tauri-apps/api/core';
import { invoke } from '../platform/commands.ts';

/** What stream pointers need from the room service. */
export interface RoomStreamPointersHost {
  readonly roomManager: GroupRoomManager | null;
  readonly localCaptures: ReadonlyMap<string, LocalCapture>;
}

/**
 * Pointers and drawings shared over streams: one receiver per local screen capture (plus a
 * default one), the local view of each stream's pointers, and sending to a watched stream.
 */
export class RoomStreamPointers {
  private readonly host: RoomStreamPointersHost;

  constructor(host: RoomStreamPointersHost) {
    this.host = host;
  }

  public pointerReceiver = new StreamPointerReceiver((snapshot) => {
    this.host.roomManager?.sendStreamPointerState(snapshot);
    const slot = stateStore.roomSlots.find((slot) => slot.isLocal && slot.pointerEligible !== false);
    this.publishPointerView(slot?.peerId || 'local', snapshot);
  });

  public pointerReceivers = new Map<string, StreamPointerReceiver>();

  public getPointerReceiver(mediaId?: string): StreamPointerReceiver {
    if (!mediaId) return this.pointerReceiver;
    let receiver = this.pointerReceivers.get(mediaId);
    if (!receiver) {
      receiver = new StreamPointerReceiver(
        (snapshot) => {
          const state = { ...snapshot, mediaId };
          this.host.roomManager?.sendStreamPointerState(state);
          const slot = stateStore.roomSlots.find((slot) => slot.isLocal && slot.mediaId === mediaId);
          if (slot) this.publishPointerView(slot.peerId, state);
        },
        async (visuals, drawingsIncluded) => {
          const sessionId = this.host.localCaptures.get(mediaId)?.bridge?.sessionId;
          if (isTauri() && sessionId)
            await invoke('update_stream_pointer_overlay', { visuals, sessionId, drawingsIncluded });
        },
      );
      this.pointerReceivers.set(mediaId, receiver);
    }
    return receiver;
  }

  public refreshStreamPointerPermissions(): void {
    this.pointerReceiver.refreshPermissions();
    for (const [id, entry] of this.host.localCaptures)
      if (entry.kind === 'screen') this.getPointerReceiver(id).refreshPermissions();
  }

  public refreshStreamPointerView(peerId: string): void {
    if (peerId !== 'local' && stateStore.subscribedStreams.has(peerId))
      this.sendStreamPointer({ kind: 'sync' }, peerId);
    this.publishPointerView(peerId, streamPointerView.state(peerId));
  }

  public publishPointerView(peerId: string, snapshot: StreamPointerState): void {
    if (!validStreamPointerState(snapshot)) return;
    const identity = {
      localPeerId: this.host.roomManager?.getLocalPeerId() ?? '',
      name: stateStore.username,
      color: generateUserColor(stateStore.username),
    };
    streamPointerView.set(peerId, snapshot, identity);
    if (stateStore.activePipPeers.has(peerId)) {
      void emitTo(`pip-${peerId.replace(/[^a-zA-Z0-9_-]/g, '_')}`, 'stream-pointer-view', {
        peerId,
        snapshot,
        identity,
      }).catch(console.warn);
    }
  }

  public sendStreamPointer(packet: StreamPointerPacket, peerId: string): void {
    const slot = stateStore.roomSlots.find((slot) => slot.peerId === peerId);
    if (validStreamPointer(packet) && slot?.pointerEligible !== false && stateStore.subscribedStreams.has(peerId)) {
      this.host.roomManager?.sendStreamPointer({ ...packet, mediaId: slot?.mediaId }, streamOwner(peerId));
    }
  }

  /** Forgets a watcher that left or stopped watching our streams. */
  public forgetWatcher(peerId: string): void {
    this.pointerReceiver.forget(peerId);
    for (const receiver of this.pointerReceivers.values()) receiver.forget(peerId);
  }
}
