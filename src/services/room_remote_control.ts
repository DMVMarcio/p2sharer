import { t } from '../i18n/index.ts';
import { isMobileDevice } from '../core/platform.ts';
import { streamOwner } from '../core/media/media_streams.ts';
import { profileImages } from '../core/profile/profile_image.ts';
import { generateUserColor } from '../p2p/room_identity.ts';
import { RemoteControlHostManager } from './remote_control_receiver.ts';
import { invoke } from '../platform/commands.ts';
import { isTauri } from '@tauri-apps/api/core';
import { stateStore } from '../core/state_store.ts';
import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { PeerInfo } from '../core/types.ts';
import type { LocalCapture } from './room_capture.ts';
import {
  RemoteControlActivityTracker,
  type ControllerInputActivity,
  type GamepadInputActivity,
  type RemoteControllerOverlayItem,
} from '../core/stream/remote_control_activity.ts';
import {
  loadRemoteControlHostDefaults,
  saveRemoteControlHostDefaults,
  type RemoteControlHostPacket,
  type RemoteControlRequest,
  type RemoteControlViewerState,
  type RemoteControllerInfo,
  type RemoteCursorImageAsset,
  type RemoteCursorSyncState,
  type RemoteInputEvent,
  type VirtualGamepadSlot,
} from '../core/stream/remote_control.ts';
import { InputEchoMeter, type EchoSummary } from '../core/stream/remote_control_latency.ts';
import { logDiagnostic } from '../core/logger.ts';
import { showToast } from '../hooks/useToast.ts';

const LATENCY_LOG_INTERVAL_MS = 10_000;

/** What remote control needs from the room service. */
export interface RoomRemoteControlHost {
  readonly roomManager: GroupRoomManager | null;
  readonly localCaptures: ReadonlyMap<string, LocalCapture>;
  readonly peers: PeerInfo[];
  /** Tells room consumers that remote control state changed. */
  notify(): void;
}

/**
 * Remote control in a room, on both sides: as host, permission requests, active controllers,
 * input forwarding to the native host and cursor images for viewers; as viewer, the control
 * session per stream, input sending and the remote cursor. Also the virtual gamepad driver
 * and per-controller input activity shown in overlays.
 */
export class RoomRemoteControl {
  public remoteControlRequests: RemoteControlRequest[] = [];
  public remoteControlElevationRequests: RemoteControlRequest[] = [];
  public remoteControllers: RemoteControllerInfo[] = [];
  public remoteControlHostBusy = false;
  public remoteControlHostPriorityEnabled = loadRemoteControlHostDefaults().hostPriorityEnabled;
  public remoteControlElevationBlocked = false;
  public remoteControlElevationReady = false;
  public remoteControlGamepadDriverAvailable = true;
  public remoteControlGamepadDriverInstallStage: 'idle' | 'downloading' | 'verifying' | 'installing' = 'idle';
  public remoteControlGamepadDriverNeedsReboot = false;
  public remoteControlVirtualGamepads: VirtualGamepadSlot[] = [];
  public remoteControlViewerStates: Record<string, RemoteControlViewerState> = {};
  public remoteCursorStates: Record<string, RemoteCursorSyncState> = {};
  public remoteCursorImages: Record<string, RemoteCursorImageAsset> = {};
  public hostCapturedCursorImages = new Map<
    string,
    { imageId: string; width: number; height: number; hotX: number; hotY: number; pngBase64: string }
  >();
  public peerSeenCursorImageIds = new Map<string, Set<string>>();
  public readonly remoteControlActivity = new RemoteControlActivityTracker();
  public remoteControlMoveQueues = new Map<
    string,
    {
      inFlight: boolean;
      pending: { sessionId: string | null; event: RemoteInputEvent } | null;
      promise?: Promise<{ accepted: boolean; hostBusy: boolean; elevationBlocked?: boolean }>;
    }
  >();
  private readonly host: RoomRemoteControlHost;
  private latency: { slotPeerId: string; meter: InputEchoMeter; loggedAt: number } | null = null;

  constructor(host: RoomRemoteControlHost) {
    this.host = host;
  }

  public readonly remoteControlHost = new RemoteControlHostManager({
    isHostSupported: () => isTauri() && !isMobileDevice(),
    getScreenStream: (mediaId) => {
      const entry =
        this.host.localCaptures.get(mediaId) ??
        (mediaId === 'default'
          ? Array.from(this.host.localCaptures.values()).find((capture) => capture.kind === 'screen')
          : undefined);
      if (!entry || entry.kind !== 'screen') return null;
      return { sessionId: entry.bridge?.sessionId, cursorCaptured: entry.mouse };
    },
    sendToPeer: (peerId, packet) => {
      this.host.roomManager?.sendRemoteControlHost(packet, peerId);
    },
    setMonitorActive: (active) => {
      const targetHint = active ? 'motion' : 'detail';
      for (const capture of this.host.localCaptures.values()) {
        if (capture.kind !== 'screen') continue;
        const track = capture.stream.getVideoTracks()[0];
        if (track && 'contentHint' in track) {
          track.contentHint = targetHint;
        }
      }
      if (!isTauri()) return;
      if (active) {
        void invoke('set_remote_control_host_priority_enabled', {
          enabled: this.remoteControlHostPriorityEnabled,
        }).catch(() => {});
      }
      return invoke('set_remote_control_active', { active });
    },
    applyInput: (controllerId, sessionId, event) => {
      if (!isTauri()) return Promise.resolve({ accepted: false, hostBusy: false, elevationBlocked: false });
      return this.dispatchCoalescedHostInput(controllerId, sessionId ?? null, event);
    },
    releaseInputs: (controllerId) => {
      if (!isTauri()) return;
      return invoke('release_remote_control_inputs', { controllerId: controllerId ?? null });
    },
    syncNativePeer: (peerId, mediaId, sessionId, authorized, mouseEnabled, keyboardEnabled, gamepadEnabled) => {
      if (!isTauri()) return;
      return invoke('set_remote_control_native_peer', {
        peerId,
        mediaId,
        sessionId: sessionId ?? null,
        authorized,
        mouseEnabled,
        keyboardEnabled,
        gamepadEnabled,
      });
    },
    ensureElevationReady: async () => {
      if (!isTauri()) return false;
      try {
        const ready = await invoke<boolean>('enable_remote_control_elevation');
        this.remoteControlElevationReady = Boolean(ready);
        this.host.notify();
        return Boolean(ready);
      } catch (err) {
        console.warn('[RemoteControl] enable_remote_control_elevation failed:', err);
        return false;
      }
    },
    setNativeControllerElevation: (peerId, mediaId, enabled) => {
      if (!isTauri()) return;
      return invoke('set_remote_control_controller_elevation', {
        controllerId: `${peerId}:${mediaId}`,
        enabled,
      });
    },
    getDefaultPermissions: () => {
      const defaults = loadRemoteControlHostDefaults();
      return {
        mouseEnabled: defaults.defaultMouseEnabled,
        keyboardEnabled: defaults.defaultKeyboardEnabled,
        gamepadEnabled: defaults.defaultGamepadEnabled,
      };
    },
    onInputActivity: (peerId, mediaId, event) => {
      this.remoteControlActivity.recordEvent(peerId, mediaId, event);
    },
    onActivityCleared: ({ peerId, mediaId, controllerKey }) => {
      if (controllerKey) this.remoteControlActivity.clearController(controllerKey);
      else if (peerId) this.remoteControlActivity.clearPeer(peerId);
      else if (mediaId) this.remoteControlActivity.clearMedia(mediaId);
      else this.remoteControlActivity.clear();
    },
    onChange: () => {
      this.remoteControlRequests = this.remoteControlHost.getRequests();
      this.remoteControlElevationRequests = this.remoteControlHost.getElevationRequests();
      this.remoteControllers = this.remoteControlHost.getControllers();
      this.remoteControlHostBusy = this.remoteControlHost.isHostBusy();
      this.remoteControlElevationBlocked = this.remoteControlHost.isElevationBlocked();
      if (isTauri() && (this.remoteControlElevationRequests.length > 0 || this.remoteControllers.length > 0)) {
        void this.refreshRemoteControlElevationReady();
      }
      this.host.notify();
    },
  });

  public dispatchCoalescedHostInput(
    controllerId: string,
    sessionId: string | null,
    event: RemoteInputEvent,
  ): Promise<{ accepted: boolean; hostBusy: boolean; elevationBlocked?: boolean }> {
    let slot = this.remoteControlMoveQueues.get(controllerId);
    if (!slot) {
      slot = { inFlight: false, pending: null };
      this.remoteControlMoveQueues.set(controllerId, slot);
    }

    if (event.kind !== 'mouseMove' && event.kind !== 'mouseDelta') {
      const queued = slot.pending;
      slot.pending = null;
      // A button or wheel carrying its own position replaces a queued absolute move. Anything
      // else queued (a relative move in pointer lock, or a move before a key) must land first,
      // or a game click fires before the aim it followed.
      const positioned =
        (event.kind === 'mouseButton' || event.kind === 'mouseWheel') && event.x !== undefined && event.y !== undefined;
      const supersededMove = queued?.event.kind === 'mouseMove' && positioned;
      if (queued && event.kind !== 'releaseAll' && !supersededMove) {
        void invoke('apply_remote_control_input', {
          controllerId,
          sessionId: queued.sessionId,
          event: queued.event,
        }).catch((err) => console.warn('[RemoteControl] apply_remote_control_input move failed:', err));
      }
      return invoke<{ accepted: boolean; hostBusy: boolean; elevationBlocked?: boolean }>(
        'apply_remote_control_input',
        {
          controllerId,
          sessionId,
          event,
        },
      ).catch((err) => {
        console.warn('[RemoteControl] apply_remote_control_input failed:', err);
        return { accepted: false, hostBusy: false, elevationBlocked: false };
      });
    }

    if (slot.inFlight) {
      if (event.kind === 'mouseDelta' && slot.pending?.event.kind === 'mouseDelta') {
        slot.pending = {
          sessionId,
          event: {
            kind: 'mouseDelta',
            dx: slot.pending.event.dx + event.dx,
            dy: slot.pending.event.dy + event.dy,
          },
        };
      } else {
        slot.pending = { sessionId, event };
      }
      return slot.promise ?? Promise.resolve({ accepted: true, hostBusy: false });
    }

    const runMove = (
      nextSessionId: string | null,
      nextEvent: RemoteInputEvent,
    ): Promise<{ accepted: boolean; hostBusy: boolean; elevationBlocked?: boolean }> => {
      slot!.inFlight = true;
      const req = invoke<{ accepted: boolean; hostBusy: boolean; elevationBlocked?: boolean }>(
        'apply_remote_control_input',
        {
          controllerId,
          sessionId: nextSessionId,
          event: nextEvent,
        },
      )
        .catch((err) => {
          console.warn('[RemoteControl] apply_remote_control_input move failed:', err);
          return { accepted: false, hostBusy: false, elevationBlocked: false };
        })
        .finally(() => {
          const queued = slot!.pending;
          slot!.pending = null;
          if (queued) {
            void runMove(queued.sessionId, queued.event);
          } else {
            slot!.inFlight = false;
            slot!.promise = undefined;
            this.remoteControlMoveQueues.delete(controllerId);
          }
        });
      slot!.promise = req;
      return req;
    };

    return runMove(sessionId, event);
  }

  public pruneRemoteControlViewerByOwner(ownerPeerId: string): void {
    const next = { ...this.remoteControlViewerStates };
    let changed = false;
    let hadActive = false;
    for (const [key, state] of Object.entries(next)) {
      if (state.hostPeerId === ownerPeerId) {
        if (state.status === 'active') hadActive = true;
        delete next[key];
        changed = true;
      }
    }
    const nextCursors = { ...this.remoteCursorStates };
    let cursorChanged = false;
    for (const [key, state] of Object.entries(nextCursors)) {
      if (state.hostPeerId === ownerPeerId) {
        delete nextCursors[key];
        cursorChanged = true;
      }
    }
    if (cursorChanged) this.remoteCursorStates = nextCursors;
    if (hadActive) this.host.roomManager?.setRemoteControlLowLatency(ownerPeerId, false);
    if (changed) this.remoteControlViewerStates = next;
  }

  public sendCursorImageToUnseenWatchers(imageId: string): void {
    const asset = this.hostCapturedCursorImages.get(imageId);
    if (!asset || !this.host.roomManager) return;
    for (const [mediaId, capture] of this.host.localCaptures) {
      if (capture.kind !== 'screen') continue;
      const watchers = this.host.roomManager.getRemoteControlWatchers(mediaId);
      for (const peerId of watchers) {
        let seen = this.peerSeenCursorImageIds.get(peerId);
        if (!seen) {
          seen = new Set();
          this.peerSeenCursorImageIds.set(peerId, seen);
        }
        if (seen.has(imageId)) continue;
        seen.add(imageId);
        this.host.roomManager.sendRemoteControlHost(
          {
            type: 'cursorImage',
            mediaId,
            imageId: asset.imageId,
            width: asset.width,
            height: asset.height,
            hotX: asset.hotX,
            hotY: asset.hotY,
            pngBase64: asset.pngBase64,
          },
          peerId,
        );
      }
    }
  }

  public handleRemoteControlHostPacket(packet: RemoteControlHostPacket, broadcasterId: string): void {
    const slot = stateStore.roomSlots.find(
      (candidate) =>
        (candidate.ownerPeerId || candidate.peerId) === broadcasterId &&
        candidate.pointerEligible !== false &&
        (candidate.mediaId || 'default') === packet.mediaId,
    );

    if (packet.type === 'cursorImage') {
      if (!slot || !stateStore.subscribedStreams.has(slot.peerId)) return;
      const existing = this.remoteCursorImages[packet.imageId];
      if (existing) return;
      const nextImages: Record<string, RemoteCursorImageAsset> = { ...this.remoteCursorImages };
      const keys = Object.keys(nextImages);
      if (keys.length >= 128) {
        delete nextImages[keys[0]];
      }
      nextImages[packet.imageId] = {
        imageId: packet.imageId,
        width: packet.width,
        height: packet.height,
        hotX: packet.hotX,
        hotY: packet.hotY,
        dataUrl: `data:image/png;base64,${packet.pngBase64}`,
      };
      this.remoteCursorImages = nextImages;
      this.host.notify();
      return;
    }

    if (packet.type === 'cursorSync') {
      const targetKey = slot?.peerId;
      if (!packet.active) {
        let changed = false;
        const nextCursors = { ...this.remoteCursorStates };
        for (const [key, state] of Object.entries(nextCursors)) {
          if (state.hostPeerId === broadcasterId && state.mediaId === packet.mediaId) {
            delete nextCursors[key];
            changed = true;
          }
        }
        if (targetKey && nextCursors[targetKey]) {
          delete nextCursors[targetKey];
          changed = true;
        }
        if (changed) {
          this.remoteCursorStates = nextCursors;
          this.host.notify();
        }
        return;
      }
      if (!targetKey || !stateStore.subscribedStreams.has(targetKey)) return;
      if (this.latency?.slotPeerId === targetKey && packet.actorPeerId !== 'host') {
        this.latency.meter.echoed(packet.x, packet.y, performance.now());
      }
      this.remoteCursorStates = {
        ...this.remoteCursorStates,
        [targetKey]: {
          mediaId: packet.mediaId,
          hostPeerId: broadcasterId,
          active: true,
          visible: packet.visible,
          x: packet.x,
          y: packet.y,
          cursorShape: packet.cursorShape,
          imageId: packet.imageId ?? '',
          mouseLocked: Boolean(packet.mouseLocked),
          hostBusy: packet.hostBusy,
          elevationBlocked:
            Boolean(packet.elevationBlocked) && !this.remoteControlViewerStates[targetKey]?.adminEnabled,
          actorPeerId: packet.actorPeerId,
          embeddedInVideo: packet.embeddedInVideo,
          updatedAt: Date.now(),
        },
      };
      this.host.notify();
      return;
    }

    const existingEntry = slot
      ? ([slot.peerId, this.remoteControlViewerStates[slot.peerId]] as const)
      : Object.entries(this.remoteControlViewerStates).find(
          ([, value]) => value.hostPeerId === broadcasterId && value.mediaId === packet.mediaId,
        );
    const slotKey = existingEntry?.[0];
    const current = existingEntry?.[1];
    if (!slotKey || !current) return;

    if (packet.type === 'accept') {
      if (current.status !== 'pending' && current.status !== 'active') return;
      if (!stateStore.subscribedStreams.has(slotKey)) return;
      const adminEnabled = Boolean(packet.adminEnabled);
      this.remoteControlViewerStates = {
        ...this.remoteControlViewerStates,
        [slotKey]: {
          ...current,
          status: 'active',
          mouseEnabled: packet.mouseEnabled,
          keyboardEnabled: packet.keyboardEnabled,
          gamepadEnabled: packet.gamepadEnabled ?? true,
          adminEnabled,
          adminRequestPending: false,
          cursorCaptured: packet.cursorCaptured,
          hostBusy: packet.hostBusy,
          elevationBlocked: adminEnabled ? false : Boolean(packet.elevationBlocked),
          cursorShape: packet.cursorShape,
          fastBinary: Boolean(packet.fastBinary),
        },
      };
      this.host.roomManager?.setRemoteControlLowLatency(current.hostPeerId, true);
      showToast(t('remoteControl.accepted'), 2500, 'success');
      this.host.notify();
      return;
    }

    if (packet.type === 'state') {
      if (current.status !== 'active') return;
      const adminEnabled = Boolean(packet.adminEnabled);
      this.remoteControlViewerStates = {
        ...this.remoteControlViewerStates,
        [slotKey]: {
          ...current,
          mouseEnabled: packet.mouseEnabled,
          keyboardEnabled: packet.keyboardEnabled,
          gamepadEnabled: packet.gamepadEnabled ?? current.gamepadEnabled,
          adminEnabled,
          adminRequestPending: adminEnabled ? false : current.adminRequestPending,
          cursorCaptured: packet.cursorCaptured,
          hostBusy: packet.hostBusy,
          elevationBlocked: adminEnabled ? false : Boolean(packet.elevationBlocked),
          cursorShape: packet.cursorShape,
        },
      };
      this.host.notify();
      return;
    }

    if (packet.type === 'elevationDecline') {
      if (current.status !== 'active') return;
      this.remoteControlViewerStates = {
        ...this.remoteControlViewerStates,
        [slotKey]: {
          ...current,
          adminEnabled: false,
          adminRequestPending: false,
        },
      };
      showToast(
        packet.reason === 'unsupported' ? t('remoteControl.unsupportedHost') : t('remoteControl.adminDeclined'),
        3000,
        'info',
      );
      this.host.notify();
      return;
    }

    if (packet.type === 'gamepadRemoved') {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('p2sharer:remote-gamepad-removed', {
            detail: { slotPeerId: slotKey, padIndex: packet.padIndex },
          }),
        );
      }
      return;
    }

    const next = { ...this.remoteControlViewerStates };
    delete next[slotKey];
    this.remoteControlViewerStates = next;
    if (current.status === 'active') {
      this.host.roomManager?.setRemoteControlLowLatency(current.hostPeerId, false);
    }
    if (packet.type === 'decline') {
      showToast(t('remoteControl.declined'), 3000, 'info');
    } else if (packet.type === 'revoke') {
      if (packet.reason === 'unsupported') showToast(t('remoteControl.unsupportedHost'), 3500, 'info');
      else if (packet.reason !== 'stream-ended') showToast(t('remoteControl.revoked'), 3000, 'info');
    }
    this.host.notify();
  }

  public toggleRemoteControlRequest(slotPeerId: string): void {
    const slot = stateStore.roomSlots.find((candidate) => candidate.peerId === slotPeerId);
    if (!slot || slot.isLocal || slot.pointerEligible === false || !stateStore.subscribedStreams.has(slotPeerId))
      return;
    const current = this.remoteControlViewerStates[slotPeerId];
    const mediaId = slot.mediaId || 'default';
    const hostPeerId = streamOwner(slotPeerId);
    if (current?.status === 'pending') {
      const next = { ...this.remoteControlViewerStates };
      delete next[slotPeerId];
      this.remoteControlViewerStates = next;
      this.host.roomManager?.sendRemoteControlClient({ type: 'cancel', mediaId: current.mediaId }, current.hostPeerId);
      this.host.notify();
      return;
    }
    if (current?.status === 'active') {
      this.stopRemoteControlViewer(slotPeerId);
      return;
    }
    if ((slot.platform ?? 'desktop') !== 'desktop') {
      showToast(t('remoteControl.unsupportedHost'), 3500, 'info');
      return;
    }
    this.remoteControlViewerStates = {
      ...this.remoteControlViewerStates,
      [slotPeerId]: {
        mediaId,
        hostPeerId,
        status: 'pending',
        mouseEnabled: true,
        keyboardEnabled: true,
        gamepadEnabled: true,
        adminEnabled: false,
        adminRequestPending: false,
        cursorCaptured: true,
        hostBusy: false,
        elevationBlocked: false,
        cursorShape: 'default',
      },
    };
    this.host.roomManager?.sendRemoteControlClient({ type: 'request', mediaId }, hostPeerId);
    this.host.notify();
  }

  public stopRemoteControlViewer(slotPeerId: string): void {
    const current = this.remoteControlViewerStates[slotPeerId];
    if (!current) return;
    const next = { ...this.remoteControlViewerStates };
    delete next[slotPeerId];
    this.remoteControlViewerStates = next;
    if (current.status === 'active') {
      this.host.roomManager?.setRemoteControlLowLatency(current.hostPeerId, false);
    }
    this.host.roomManager?.sendRemoteControlClient(
      { type: current.status === 'pending' ? 'cancel' : 'release', mediaId: current.mediaId },
      current.hostPeerId,
    );
    this.host.notify();
  }

  public sendRemoteControlInput(slotPeerId: string, event: RemoteInputEvent): void {
    const current = this.remoteControlViewerStates[slotPeerId];
    if (!current || current.status !== 'active' || !stateStore.subscribedStreams.has(slotPeerId)) return;
    if (
      (event.kind === 'mouseMove' ||
        event.kind === 'mouseDelta' ||
        event.kind === 'mouseButton' ||
        event.kind === 'mouseWheel') &&
      !current.mouseEnabled
    ) {
      return;
    }
    if (event.kind === 'key' && !current.keyboardEnabled) {
      return;
    }
    if ((event.kind === 'gamepadState' || event.kind === 'gamepadDisconnect') && !current.gamepadEnabled) {
      return;
    }
    this.host.roomManager?.sendRemoteControlClient(
      { type: 'input', mediaId: current.mediaId, event },
      current.hostPeerId,
    );
    if (event.kind === 'mouseMove') this.measureLatency(slotPeerId, event.x, event.y);
  }

  private measureLatency(slotPeerId: string, x: number, y: number): void {
    const now = performance.now();
    if (this.latency?.slotPeerId !== slotPeerId) {
      this.latency = { slotPeerId, meter: new InputEchoMeter(), loggedAt: now };
    }
    this.latency.meter.sent(x, y, now);
    if (now - this.latency.loggedAt < LATENCY_LOG_INTERVAL_MS) return;
    this.latency.loggedAt = now;
    const echo = this.latency.meter.take();
    if (echo) void this.logLatency(slotPeerId, echo);
  }

  /**
   * The response on screen takes the echo plus the time the video waits and decodes here. Capture
   * and encoding on the host are not visible from this side, so the total is a lower bound.
   */
  private async logLatency(slotPeerId: string, echo: EchoSummary): Promise<void> {
    const stats = await this.host.roomManager?.getPeerStats(slotPeerId).catch(() => null);
    const videoDelayMs = stats?.videoDelayMs ?? null;
    logDiagnostic('INFO', 'remoteControl.latency', 'Viewer input latency', {
      samples: echo.samples,
      echoMedianMs: echo.medianMs,
      echoP95Ms: echo.p95Ms,
      networkRttMs: stats?.pingMs ?? null,
      videoDelayMs,
      minimumToScreenMs: videoDelayMs === null ? null : echo.medianMs + videoDelayMs,
    });
  }

  public requestRemoteControlElevation(slotPeerId: string): void {
    const current = this.remoteControlViewerStates[slotPeerId];
    if (!current || current.status !== 'active' || current.adminEnabled || current.adminRequestPending) return;
    if (!stateStore.subscribedStreams.has(slotPeerId)) return;
    this.remoteControlViewerStates = {
      ...this.remoteControlViewerStates,
      [slotPeerId]: {
        ...current,
        adminRequestPending: true,
      },
    };
    this.host.roomManager?.sendRemoteControlClient(
      { type: 'requestElevation', mediaId: current.mediaId },
      current.hostPeerId,
    );
    this.host.notify();
  }

  public cancelRemoteControlElevation(slotPeerId: string): void {
    const current = this.remoteControlViewerStates[slotPeerId];
    if (!current || current.status !== 'active' || !current.adminRequestPending) return;
    this.remoteControlViewerStates = {
      ...this.remoteControlViewerStates,
      [slotPeerId]: {
        ...current,
        adminRequestPending: false,
      },
    };
    this.host.roomManager?.sendRemoteControlClient(
      { type: 'cancelElevation', mediaId: current.mediaId },
      current.hostPeerId,
    );
    this.host.notify();
  }

  public answerRemoteControlRequest(
    requestId: string,
    accept: boolean,
    permissions?: { mouseEnabled?: boolean; keyboardEnabled?: boolean; gamepadEnabled?: boolean },
  ): void {
    this.remoteControlHost.answerRequest(requestId, accept, permissions);
  }

  public async answerRemoteControlElevation(requestId: string, accept: boolean): Promise<boolean> {
    return this.remoteControlHost.answerElevationRequest(requestId, accept);
  }

  public async setRemoteControllerAdminPermission(peerId: string, mediaId: string, enabled: boolean): Promise<boolean> {
    return this.remoteControlHost.setControllerAdminPermission(peerId, mediaId, enabled);
  }

  public async refreshRemoteControlElevationReady(): Promise<boolean> {
    if (!isTauri()) return false;
    try {
      const ready = await invoke<boolean>('is_remote_control_elevation_ready');
      if (ready !== this.remoteControlElevationReady) {
        this.remoteControlElevationReady = Boolean(ready);
        this.host.notify();
      }
      return Boolean(ready);
    } catch {
      return this.remoteControlElevationReady;
    }
  }

  public setRemoteControllerPermissions(
    peerId: string,
    mediaId: string,
    patch: { mouseEnabled?: boolean; keyboardEnabled?: boolean; gamepadEnabled?: boolean },
  ): void {
    this.remoteControlHost.setControllerPermissions(peerId, mediaId, patch);
  }

  public revokeRemoteController(peerId: string, mediaId: string): void {
    this.remoteControlHost.revokeController(peerId, mediaId, 'revoked');
  }

  public async setRemoteControlHostPriorityEnabled(enabled: boolean): Promise<void> {
    this.remoteControlHostPriorityEnabled = enabled;
    const current = loadRemoteControlHostDefaults();
    saveRemoteControlHostDefaults({ ...current, hostPriorityEnabled: enabled });
    this.host.notify();
    if (!isTauri()) return;
    try {
      await invoke('set_remote_control_host_priority_enabled', { enabled });
    } catch (err) {
      console.warn('[RemoteControl] Failed to update host priority setting:', err);
    }
  }

  public async recheckRemoteControlGamepadDriver(): Promise<void> {
    if (!isTauri()) return;
    try {
      const snap = await invoke<{ driverAvailable: boolean; gamepads: VirtualGamepadSlot[] }>(
        'recheck_remote_control_gamepad_driver',
      );
      if (snap) {
        this.remoteControlGamepadDriverAvailable = Boolean(snap.driverAvailable);
        if (this.remoteControlGamepadDriverAvailable) {
          this.remoteControlGamepadDriverNeedsReboot = false;
        }
        this.remoteControlVirtualGamepads = Array.isArray(snap.gamepads) ? snap.gamepads : [];
        this.host.notify();
      }
    } catch (err) {
      console.warn('[Gamepad] Failed to probe ViGEmBus driver:', err);
    }
  }

  public async installRemoteControlGamepadDriver(): Promise<void> {
    if (!isTauri() || this.remoteControlGamepadDriverInstallStage !== 'idle') return;
    this.remoteControlGamepadDriverInstallStage = 'downloading';
    this.remoteControlGamepadDriverNeedsReboot = false;
    this.host.notify();
    try {
      const result = await invoke<{ status: string; driverAvailable: boolean }>(
        'install_remote_control_gamepad_driver',
      );
      if (result) {
        this.remoteControlGamepadDriverAvailable = Boolean(result.driverAvailable);
        if (result.status === 'installed' || result.status === 'already_installed') {
          this.remoteControlGamepadDriverNeedsReboot = false;
          showToast(t('remoteControl.vigemInstalledToast'), 3500, 'success');
        } else if (result.status === 'reboot_required') {
          this.remoteControlGamepadDriverNeedsReboot = true;
          showToast(t('remoteControl.vigemRebootToast'), 6000, 'info');
        } else if (result.status === 'cancelled') {
          showToast(t('remoteControl.vigemInstallCancelledToast'), 3500, 'info');
        }
      }
    } catch (err) {
      console.warn('[Gamepad] Failed to install ViGEmBus driver:', err);
      showToast(t('remoteControl.vigemInstallFailedToast'), 5000, 'error');
    } finally {
      this.remoteControlGamepadDriverInstallStage = 'idle';
      this.host.notify();
    }
  }

  public async reorderRemoteControlGamepads(orderedIds: string[]): Promise<void> {
    if (!isTauri() || orderedIds.length === 0) return;
    try {
      await invoke('reorder_remote_control_gamepads', { orderedIds });
    } catch (err) {
      console.warn('[Gamepad] Failed to reorder virtual gamepads:', err);
    }
  }

  public subscribeRemoteControlActivity(listener: () => void): () => void {
    return this.remoteControlActivity.subscribe(listener);
  }

  public getControllerInputActivity(peerId: string, mediaId: string): ControllerInputActivity {
    return this.remoteControlActivity.getControllerActivity(`${peerId}:${mediaId}`);
  }

  public getGamepadInputActivity(slotId: string): GamepadInputActivity {
    return this.remoteControlActivity.getGamepadActivity(slotId);
  }

  public buildOverlayItemForController(ctrl: RemoteControllerInfo, now: number): RemoteControllerOverlayItem {
    const peer = this.host.peers.find((item) => item.id === ctrl.peerId);
    const name = peer?.username || ctrl.peerId.slice(0, 6);
    const color = profileImages.color(ctrl.peerId) || generateUserColor(name);
    const activity = this.remoteControlActivity.getControllerActivity(`${ctrl.peerId}:${ctrl.mediaId}`, now);
    return {
      peerId: ctrl.peerId,
      name,
      color,
      avatarDataUrl: profileImages.url(ctrl.peerId) ?? null,
      mouseEnabled: ctrl.mouseEnabled,
      keyboardEnabled: ctrl.keyboardEnabled,
      gamepadEnabled: ctrl.gamepadEnabled,
      mouseActive: activity.mouseActive,
      keyboardActive: activity.keyboardActive,
      gamepadActive: activity.gamepadActive,
      mouseSeq: activity.mouseSeq,
      keyboardSeq: activity.keyboardSeq,
      gamepadSeq: activity.gamepadSeq,
    };
  }

  public getRemoteControlOverlayItemsForMedia(mediaId: string): RemoteControllerOverlayItem[] {
    const now = Date.now();
    return this.remoteControllers
      .filter((ctrl) => ctrl.mediaId === mediaId || ctrl.mediaId === 'default' || mediaId === 'default')
      .map((ctrl) => this.buildOverlayItemForController(ctrl, now));
  }

  public async disconnectRemoteControlGamepad(slot: {
    id: string;
    peerId: string;
    mediaId: string;
    padIndex: number;
  }): Promise<void> {
    if (!isTauri()) return;
    try {
      await invoke('disconnect_remote_control_gamepad', { id: slot.id });
      this.host.roomManager?.sendRemoteControlHost(
        { type: 'gamepadRemoved', mediaId: slot.mediaId, padIndex: slot.padIndex },
        slot.peerId,
      );
    } catch (err) {
      console.warn('[Gamepad] Failed to disconnect virtual gamepad:', err);
    }
  }
}
