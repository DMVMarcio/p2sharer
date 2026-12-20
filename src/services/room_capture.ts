import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { PeerInfo } from '../core/types.ts';
import type { RoomRemoteControl } from './room_remote_control.ts';
import type { RoomStreamPointers } from './room_stream_pointers.ts';
import { streamSlotKey, type MediaKind, type StreamDescriptor } from '../core/media/media_streams.ts';
import { isMobileDevice } from '../core/platform.ts';
import { localizeError, t } from '../i18n/index.ts';
import { isTauri } from '@tauri-apps/api/core';
import { invoke } from '../platform/commands.ts';
import { AudioBridge } from '../audio/audio_bridge.ts';
import { stateStore } from '../core/state_store.ts';
import { NativeVideoBridge } from '../video/native_video_bridge.ts';
import { MediaCoordinator } from '../p2p/media_coordinator.ts';
import { showToast } from '../hooks/useToast.ts';
import { pipService } from './pip_service.ts';

/** A local screen, window or camera capture published to the room. */
export interface LocalCapture {
  sourceId: string;
  kind: MediaKind;
  stream: MediaStream;
  bridge?: NativeVideoBridge;
  fps: number;
  resolution: { width: number; height: number };
  mouse: boolean;
  quality: number;
  bitrate: number;
}

/** What local capture needs from the room service. */
export interface RoomCaptureHost {
  readonly roomManager: GroupRoomManager | null;
  readonly peers: PeerInfo[];
  readonly pointers: RoomStreamPointers;
  readonly remoteControl: RoomRemoteControl;
  /** Tells room consumers that capture state changed. */
  notify(): void;
}

/**
 * Local screen, window and camera captures published to the room: starting and editing them
 * one transition at a time, the shared capture audio, preview consumers and stopping.
 */
export class RoomCapture {
  public audioBridge = new AudioBridge();
  public localCaptures = new Map<string, LocalCapture>();
  private captureTransition: Promise<void> = Promise.resolve();
  private readonly host: RoomCaptureHost;

  constructor(host: RoomCaptureHost) {
    this.host = host;
  }

  public prepareCaptureAudio(): void {
    if (!isTauri()) return;
    if (Array.from(this.localCaptures.values()).some((entry) => entry.kind === 'screen')) return;
    this.audioBridge.prepare();
  }

  public releaseUnusedCaptureAudio(): void {
    if (!isTauri()) return;
    if (Array.from(this.localCaptures.values()).some((entry) => entry.kind === 'screen')) return;
    this.audioBridge.stop();
  }

  public startCapture(
    sourceId: string,
    fps: number,
    res: { width: number; height: number },
    mouse: boolean,
    quality = 90,
    label?: string,
    prepared?: { sourceId: string; stream: MediaStream; bridge?: NativeVideoBridge },
    bitrate = stateStore.currentBitrate,
  ): Promise<void> {
    const editingId = stateStore.editingStreamId;
    const captureStarted = performance.now();
    console.info('[RoomService] Capture transition requested', {
      sourceId,
      editingId,
      fps,
      resolution: res,
      bitrate,
      prepared: !!prepared,
      nativeSession: prepared?.bridge?.sessionId,
    });
    const manager = this.host.roomManager;
    const task = this.captureTransition.then(async () => {
      if (!manager || manager !== this.host.roomManager) throw new Error(t('message.bf66db69d5a4'));
      if (prepared && prepared.sourceId !== sourceId) throw new Error(t('message.fd5594ea5b0a'));
      const previous = editingId ? this.localCaptures.get(editingId) : undefined;
      if (editingId && !previous) throw new Error(t('message.114345ccaf14'));
      if (!previous && this.localCaptures.size >= 16) throw new Error(t('message.00499022bcb0'));
      const kind: MediaKind = sourceId.startsWith('camera:') ? 'camera' : 'screen';
      if (previous && kind !== previous.kind) throw new Error(t('message.eae4d3abfdf0'));
      if (previous && kind === 'camera' && sourceId === previous.sourceId && !prepared) {
        await previous.stream.getVideoTracks()[0].applyConstraints({
          width: { ideal: res.width },
          height: { ideal: res.height },
          frameRate: { ideal: fps, max: fps },
        });
        manager.updateMediaSettings(editingId!, fps, bitrate);
        Object.assign(previous, { fps, bitrate, resolution: res, quality, mouse });
        this.syncCaptureState();
        console.info('[RoomService] Camera edit applied', {
          sourceId,
          mediaId: editingId,
          settings: previous.stream.getVideoTracks()[0].getSettings(),
          elapsedMs: Math.round(performance.now() - captureStarted),
        });
        showToast(t('message.d1943a972148'), 3500, 'success');
        return;
      }
      const id = editingId || crypto.randomUUID();
      const bridge =
        prepared?.bridge || (isTauri() && kind === 'screen' ? new NativeVideoBridge(crypto.randomUUID()) : undefined);
      let stream: MediaStream | undefined;
      let acquiredAudio: MediaStreamTrack | null = null;
      try {
        if (!this.localCaptures.size)
          await MediaCoordinator.prepareCodecPreferences(res.width, res.height, fps, bitrate * 1000);
        stream =
          prepared?.stream ||
          (bridge
            ? await bridge.startCapture(sourceId, fps, res, mouse, quality, manager.getPeerVideoReceiveCodecs())
            : await navigator.mediaDevices.getUserMedia({
                audio: false,
                video: {
                  ...(sourceId.slice(7) ? { deviceId: { exact: sourceId.slice(7) } } : {}),
                  width: { ideal: res.width },
                  height: { ideal: res.height },
                  frameRate: { ideal: fps, max: fps },
                },
              }));
        if (manager !== this.host.roomManager) throw new Error(t('message.bf66db69d5a4'));
        const track = stream.getVideoTracks()[0];
        if (!track || track.readyState === 'ended') throw new Error(t('message.06ca1dffe31a'));
        // Keep the capture bridge's track container separate from the broadcast container.
        // Live replacement mutates only the latter; disposing the old bridge must not stop the new track.
        if (!previous) stream = new MediaStream(stream.getTracks());
        track.contentHint = kind === 'camera' ? 'motion' : 'detail';
        const hasAudioTrack =
          kind === 'screen' &&
          isTauri() &&
          !Array.from(this.localCaptures.values()).some((entry) => entry.kind === 'screen');
        if (!previous && hasAudioTrack) {
          this.audioBridge.setRemoteConsumersActive(this.host.peers.length > 0);
          acquiredAudio = await this.audioBridge.startCapture(
            stateStore.isAudioFilterFullAudio ? 'full' : stateStore.selectedFilterMode,
            stateStore.isAudioFilterFullAudio ? [] : stateStore.getActiveFilterPids(),
            stateStore.isAudioFilterFullAudio ? [] : stateStore.getActiveFilterNames(),
            stateStore.isAudioFilterFullAudio ? [] : stateStore.getActiveFilterSubKeys(),
          );
          if (acquiredAudio) stream.addTrack(acquiredAudio);
        }
        const descriptor: StreamDescriptor = {
          id,
          kind,
          get label() {
            return (
              label ||
              (kind === 'camera'
                ? t('message.dafb61aca12d')
                : sourceId.startsWith('window:')
                  ? t('message.28014ef35252')
                  : t('message.2d31efc9c2ed'))
            ).slice(0, 200);
          },
          videoTrackId: track.id,
          fps,
          bitrate,
          hasAudio: previous
            ? previous.stream.getAudioTracks().length > 0
            : Boolean(acquiredAudio || stream.getAudioTracks().length > 0),
        };
        const slotPreviewKey = streamSlotKey('local', id);
        const initialPreview = Boolean(
          stateStore.localPreviewStreams[slotPreviewKey] ??
          stateStore.localPreviewStreams[id] ??
          stateStore.localPreviewStreams['local'] ??
          kind === 'camera',
        );
        let capture:
          | {
              sourceId: string;
              kind: MediaKind;
              stream: MediaStream;
              bridge?: NativeVideoBridge;
              fps: number;
              resolution: { width: number; height: number };
              mouse: boolean;
              quality: number;
              bitrate: number;
            }
          | undefined;
        try {
          if (previous) {
            capture = {
              sourceId,
              kind,
              stream: previous.stream,
              bridge,
              fps,
              resolution: res,
              mouse,
              quality,
              bitrate,
            };
            this.localCaptures.set(id, capture);
            bridge?.setConsumerActive('local-preview', initialPreview);
            await manager.replaceMediaTrack(id, track, descriptor);
            this.host.pointers.pointerReceivers.get(id)?.clear();
            this.host.pointers.pointerReceivers.delete(id);
            stream = previous.stream;
            manager.syncCaptureConsumers(id);
            if (prepared?.bridge) prepared.bridge.setConsumerActive('modal-preview', false);
            bridge?.requestKeyframe();
            const slot = stateStore.roomSlots.find((slot) => slot.isLocal && slot.mediaId === id);
            if (slot) pipService.updateStream(slot.peerId, stream);
          } else {
            capture = { sourceId, kind, stream, bridge, fps, resolution: res, mouse, quality, bitrate };
            this.localCaptures.set(id, capture);
            bridge?.setConsumerActive('local-preview', initialPreview);
            manager.shareStream(stream, bitrate * 1000, fps, descriptor);
            if (prepared?.bridge) prepared.bridge.setConsumerActive('modal-preview', false);
            bridge?.requestKeyframe();
          }
          track.onended = () => {
            if (this.localCaptures.get(id) === capture) this.stopTransmission(id);
          };
          if (bridge)
            bridge.onCaptureNotice = (notice) => {
              if (this.localCaptures.get(id) !== capture || notice.reason !== 'capture_excluded') return;
              showToast(
                notice.title
                  ? t('capture.excludedWindow', { title: notice.title })
                  : t('capture.excludedWindowUntitled'),
                8000,
                'info',
              );
            };
          if (bridge)
            bridge.onFallbackNeeded = () => {
              if (this.localCaptures.get(id) === capture) {
                showToast(t('message.e018f7492e19'));
                this.stopTransmission(id);
              }
            };
          if (previous?.bridge) await previous.bridge.stopCapture();
          if (previous && !previous.bridge)
            previous.stream
              .getVideoTracks()
              .filter((item) => item !== track)
              .forEach((item) => item.stop());
          this.syncCaptureState();
          console.info('[RoomService] Capture published', {
            sourceId,
            mediaId: id,
            kind,
            nativeSession: bridge?.sessionId,
            settings: track.getSettings(),
            elapsedMs: Math.round(performance.now() - captureStarted),
          });
          showToast(previous ? t('message.d1943a972148') : t('message.3c3d7ea79d61'));
        } catch (innerError) {
          if (previous && this.localCaptures.get(id) === capture) {
            this.localCaptures.set(id, previous);
          } else if (!previous && capture && this.localCaptures.get(id) === capture) {
            this.localCaptures.delete(id);
          }
          throw innerError;
        }
      } catch (error) {
        if (!previous) {
          acquiredAudio?.stop();
          if (!Array.from(this.localCaptures.values()).some((entry) => entry.kind === 'screen')) {
            this.audioBridge.stop();
          }
        }
        if (bridge) await bridge.stopCapture();
        else if (stream && stream !== previous?.stream) stream.getTracks().forEach((track) => track.stop());
        showToast(t('message.5a1156df731c', { v0: localizeError(error) }), 3500, 'error');
        throw error;
      }
    });
    this.captureTransition = task.catch(async (error) => {
      console.error('[RoomService] Capture transition failed', {
        sourceId,
        editingId,
        fps,
        resolution: res,
        bitrate,
        nativeSession: prepared?.bridge?.sessionId,
        elapsedMs: Math.round(performance.now() - captureStarted),
        error,
      });
      if (prepared?.bridge) await prepared.bridge.stopCapture();
      else prepared?.stream.getTracks().forEach((track) => track.stop());
    });
    return task;
  }

  public syncCaptureState() {
    stateStore.set((state) => {
      state.isSharingScreen = Array.from(this.localCaptures.values()).some((entry) => entry.kind === 'screen');
      if (isMobileDevice()) {
        state.isSidebarCollapsed = true;
      }
    });
    const screen = Array.from(this.localCaptures.values()).find((entry) => entry.kind === 'screen');
    if (isTauri())
      void invoke('select_pointer_capture', { sessionId: screen?.bridge?.sessionId || null }).catch(console.warn);
    for (const [id, entry] of this.localCaptures) {
      if (entry.kind === 'screen') this.host.remoteControl.remoteControlHost.notifyStreamUpdated(id);
    }
    this.host.notify();
  }

  public stopTransmission(id: string, notifyManager = true) {
    const entry = this.localCaptures.get(id);
    if (!entry) return;
    this.host.remoteControl.remoteControlHost.forgetMedia(id);
    this.host.pointers.pointerReceivers.get(id)?.clear();
    this.host.pointers.pointerReceivers.delete(id);
    this.localCaptures.delete(id);
    if (notifyManager) this.host.roomManager?.stopStream(id);
    if (entry.bridge) void entry.bridge.stopCapture();
    else entry.stream.getTracks().forEach((track) => track.stop());
    if (!Array.from(this.localCaptures.values()).some((capture) => capture.kind === 'screen')) {
      this.audioBridge.stop();
      this.host.pointers.pointerReceiver.clear();
    }
    this.syncCaptureState();
  }

  public stopScreenSharing(): void {
    this.host.remoteControl.remoteControlHost.clear();
    this.host.remoteControl.hostCapturedCursorImages.clear();
    this.host.remoteControl.peerSeenCursorImageIds.clear();
    this.host.roomManager?.stopStream();
    for (const id of [...this.localCaptures.keys()]) this.stopTransmission(id, false);
    this.host.pointers.pointerReceiver.clear();
    this.audioBridge.stop();
    this.syncCaptureState();
  }

  public editTransmission(id: string) {
    stateStore.set((state) => {
      state.editingStreamId = id;
    });
  }

  public setCaptureConsumer(key: string | MediaStream, consumerId: string, active: boolean): void {
    for (const [id, entry] of this.localCaptures) {
      if (key === 'local' || id === key || entry.stream === key || entry.sourceId === key) {
        entry.bridge?.setConsumerActive(consumerId, active);
      }
    }
  }
}
