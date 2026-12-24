import { selfId } from '@trystero-p2p/core';
import { streamOwner } from '../core/media/media_streams.ts';
import type { NicknameStyle } from '../core/profile/nickname_style.ts';
import type { StreamWatcher } from '../core/types.ts';
import type { PeerTracker } from './peer_tracker.ts';

/** Room state the watch tracker reads; the room manager owns presence and media. */
export interface RoomStreamWatchHost {
  getPeerTracker(): PeerTracker;
  getUsername(): string;
  getLocalNicknameStyle(): NicknameStyle | undefined;
  getPeerNicknameStyle(peerId: string): NicknameStyle | undefined;
  hasLocalStream(): boolean;
  isLocalMedia(mediaId: string): boolean;
  remoteHasMedia(owner: string, mediaId: string): boolean;
  /** Broadcasts `watch_status` with this client's full watch snapshot. */
  sendWatchState(payload: { watching: string[]; revision: number }): void;
  /** `ongoing` marks a watch that already existed when this client learned about it. */
  onWatchStarted(watcherId: string, watcherName: string, broadcasterId: string, ongoing: boolean): void;
  /** `streamEnded` marks a watch closed by the transmission itself ending. */
  onWatchStopped(watcherId: string, watcherName: string, broadcasterId: string, streamEnded: boolean): void;
  notifyStreamsUpdate(): void;
}

/** Legacy per-stream event or a full revisioned snapshot, as sent over `watch_status`. */
export interface WatchStatusPayload {
  broadcasterId?: string;
  isWatching?: boolean;
  watcherName?: string;
  watching?: unknown;
  revision?: unknown;
}

const WATCH_KEY = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)?$/;
const MAX_WATCHED = 256;

/**
 * Who watches which stream. Keys are a broadcaster id or a stream slot (`owner/mediaId`);
 * this client publishes revisioned snapshots of what it watches so missed stop events heal.
 */
export class RoomStreamWatchController {
  private readonly host: RoomStreamWatchHost;
  private localWatching = new Set<string>();
  private watchRevision = 0;
  private remoteWatchRevisions = new Map<string, number>();

  constructor(host: RoomStreamWatchHost) {
    this.host = host;
  }

  /** The watch snapshot carried by presence payloads. */
  public presence(): { watching: string[]; watchRevision: number } {
    return { watching: [...this.localWatching], watchRevision: this.watchRevision };
  }

  public watch(broadcasterId: string): void {
    const owner = streamOwner(broadcasterId);
    if (owner === 'local' || owner === selfId || this.localWatching.has(broadcasterId)) return;
    this.localWatching.add(broadcasterId);
    this.host.getPeerTracker().addWatcher(broadcasterId, selfId, this.host.getUsername());
    this.publish();
    this.host.onWatchStarted(selfId, this.host.getUsername(), owner, false);
    this.host.notifyStreamsUpdate();
  }

  public stopWatching(broadcasterId: string): void {
    if (!this.localWatching.delete(broadcasterId)) return;
    this.host.getPeerTracker().removeWatcher(broadcasterId, selfId);
    this.publish();
    this.host.onWatchStopped(selfId, this.host.getUsername(), streamOwner(broadcasterId), false);
    this.host.notifyStreamsUpdate();
  }

  public receive(watcherPeerId: string, data: WatchStatusPayload | null | undefined): void {
    if (data?.watching !== undefined) {
      this.applySnapshot(watcherPeerId, data.watching, data.revision);
      return;
    }
    if (!data || typeof data.isWatching !== 'boolean') return;
    const tracker = this.host.getPeerTracker();
    const watcherName = tracker.getUsername(watcherPeerId) || `Participante (${watcherPeerId.slice(0, 4)})`;
    const broadcasterId = data.broadcasterId;
    if (
      typeof broadcasterId !== 'string' ||
      (streamOwner(broadcasterId) !== selfId && !tracker.isVerified(streamOwner(broadcasterId))) ||
      streamOwner(broadcasterId) === watcherPeerId
    )
      return;

    const isAlreadyWatching = tracker.getWatchers(broadcasterId).some((w) => w.peerId === watcherPeerId);
    if (data.isWatching && !isAlreadyWatching) {
      tracker.addWatcher(broadcasterId, watcherPeerId, watcherName);
      this.host.onWatchStarted(watcherPeerId, watcherName, broadcasterId, false);
      this.host.notifyStreamsUpdate();
    } else if (!data.isWatching && isAlreadyWatching) {
      tracker.removeWatcher(broadcasterId, watcherPeerId);
      this.host.onWatchStopped(watcherPeerId, watcherName, broadcasterId, false);
      this.host.notifyStreamsUpdate();
    }
  }

  /** Snapshots repair missed stop events and populate late joiners without treating received media as viewing. */
  public applySnapshot(watcherId: string, value: unknown, revision: unknown): void {
    const tracker = this.host.getPeerTracker();
    if (
      !tracker.isVerified(watcherId) ||
      !Array.isArray(value) ||
      value.length > MAX_WATCHED ||
      !value.every((key) => typeof key === 'string' && key.length <= 250 && WATCH_KEY.test(key)) ||
      !Number.isSafeInteger(revision) ||
      (revision as number) < 0 ||
      (revision as number) < (this.remoteWatchRevisions.get(watcherId) ?? -1)
    )
      return;
    // The first snapshot and repeats of a known one describe existing watches, not a new action.
    const previousRevision = this.remoteWatchRevisions.get(watcherId);
    const ongoing = previousRevision === undefined || previousRevision === revision;
    this.remoteWatchRevisions.set(watcherId, revision as number);
    const targets = new Set<string>(
      value.filter((key) => {
        const owner = streamOwner(key);
        if (owner === watcherId || (owner !== selfId && !tracker.isVerified(owner))) return false;
        const mediaId = key.split('/')[1];
        if (mediaId)
          return owner === selfId ? this.host.isLocalMedia(mediaId) : this.host.remoteHasMedia(owner, mediaId);
        return owner === selfId ? this.host.hasLocalStream() : tracker.isStreaming(owner);
      }),
    );
    const old = new Set(tracker.getWatchedStreams(watcherId));
    const name = tracker.getUsername(watcherId) || 'Participante';
    for (const key of old)
      if (!targets.has(key)) {
        tracker.removeWatcher(key, watcherId);
        this.host.onWatchStopped(watcherId, name, streamOwner(key), ongoing);
      }
    for (const key of targets)
      if (!old.has(key)) {
        tracker.addWatcher(key, watcherId, name);
        this.host.onWatchStarted(watcherId, name, streamOwner(key), ongoing);
      }
    this.host.notifyStreamsUpdate();
  }

  /** Ends every watch of a stream (or all streams of a broadcaster) when it stops or leaves. */
  public cleanup(broadcasterId: string): void {
    const tracker = this.host.getPeerTracker();
    const target = broadcasterId === 'local' ? selfId : broadcasterId;
    const keys = target.includes('/') ? [target] : tracker.getStreamKeys(target);
    for (const key of keys) {
      for (const watcher of tracker.getWatchers(key)) {
        tracker.removeWatcher(key, watcher.peerId);
        this.host.onWatchStopped(watcher.peerId, watcher.username, streamOwner(target), true);
      }
      if (this.localWatching.delete(key)) this.publish();
    }
    this.host.notifyStreamsUpdate();
  }

  public watchers(broadcasterId: string): StreamWatcher[] {
    const tracker = this.host.getPeerTracker();
    const target = broadcasterId.replace(/^local(?=\/|$)/, selfId);
    const keys = target.includes('/') ? [target] : tracker.getStreamKeys(target);
    const ids = new Set(keys.flatMap((key) => tracker.getWatchers(key).map((watcher) => watcher.peerId)));
    return [...ids]
      .filter((id) => id !== streamOwner(target) && (id === selfId || tracker.isVerified(id)))
      .map((id) => ({
        peerId: id,
        username: id === selfId ? this.host.getUsername() : tracker.getUsername(id) || 'Participante',
        nicknameStyle: id === selfId ? this.host.getLocalNicknameStyle() : this.host.getPeerNicknameStyle(id),
        isSelf: id === selfId,
      }));
  }

  /** Ends a departed peer's broadcasts' watches and forgets its snapshot revision. */
  public removePeer(peerId: string): void {
    this.cleanup(peerId);
    this.remoteWatchRevisions.delete(peerId);
  }

  public clear(): void {
    this.localWatching.clear();
    this.remoteWatchRevisions.clear();
  }

  private publish(): void {
    this.watchRevision++;
    this.host.sendWatchState({ watching: [...this.localWatching], revision: this.watchRevision });
  }
}
