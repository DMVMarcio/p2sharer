import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from '@tauri-apps/api/core';
import {
  streamPointerClampedPosition,
  streamPointerPosition,
  streamPointerVideoRect,
} from '../../core/stream/stream_pointer.ts';
import {
  hasMeaningfulGamepadInput,
  readGamepadSnapshotState,
  type GamepadSnapshotState,
  type RemoteControlStatus,
  type RemoteControlViewerState,
  type RemoteCursorImageAsset,
  type RemoteCursorShape,
  type RemoteCursorSyncState,
  type RemoteMouseButton,
} from '../../core/stream/remote_control.ts';
import {
  loadInputBindings,
  matchesShortcut,
  resolveGamepadProfile,
  resolveKeyRemapping,
  subscribeInputBindings,
} from '../../core/ui/input_bindings.ts';
import { isNeutralKeyboardGamepadState } from '../../core/ui/keyboard_gamepad.ts';
import { KEYBOARD_GAMEPAD_PAD_INDEX } from '../../core/ui/keyboard_gamepad_config.ts';
import { invoke } from '../../platform/commands.ts';
import { logDiagnostic } from '../../core/logger.ts';
import { roomService } from '../../services/room_service.ts';
import { useKeyboardGamepad } from './useKeyboardGamepad.ts';

interface ImmersiveKeyPayload {
  vk: number;
  code: string;
  key: string;
  down: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

const persistedImmersiveByPeer = new Map<string, boolean>();
const immersiveHookClaimants = new Map<string, { hoverActive: boolean }>();
const activeGamepadsBySlotPeer = new Map<string, Set<number>>();
let lastImmersiveSync: { enabled: boolean; hoverActive: boolean } | null = null;
let immersiveSyncQueue: Promise<void> = Promise.resolve();

function queueImmersiveHookSync(enabled: boolean, hoverActive: boolean): void {
  immersiveSyncQueue = immersiveSyncQueue
    .then(() => invoke('set_remote_control_immersive', { enabled, hoverActive }))
    .then(() => undefined)
    .catch(() => {});
}

function updateImmersiveHookClaimant(claimantId: string, live: boolean, hoverActive: boolean): void {
  if (live) {
    immersiveHookClaimants.set(claimantId, { hoverActive });
  } else {
    immersiveHookClaimants.delete(claimantId);
  }
  let anyEnabled = false;
  let anyHover = false;
  for (const entry of immersiveHookClaimants.values()) {
    anyEnabled = true;
    if (entry.hoverActive) anyHover = true;
  }
  if (!lastImmersiveSync || lastImmersiveSync.enabled !== anyEnabled || lastImmersiveSync.hoverActive !== anyHover) {
    lastImmersiveSync = { enabled: anyEnabled, hoverActive: anyHover };
    queueImmersiveHookSync(anyEnabled, anyHover);
  }
}

interface RawMouseDeltaPayload {
  dx: number;
  dy: number;
}

export interface RemoteControlHookState {
  status: RemoteControlStatus;
  pending: boolean;
  active: boolean;
  hostBusy: boolean;
  elevationBlocked: boolean;
  adminEnabled: boolean;
  adminRequestPending: boolean;
  mouseEnabled: boolean;
  keyboardEnabled: boolean;
  gamepadEnabled: boolean;
  /** The keyboard and mouse currently act as a virtual gamepad for this session. */
  keyboardGamepadActive: boolean;
  /** Mouse lock can be used: the host allows the mouse, or the virtual pad steers a stick with it. */
  mouseLockAvailable: boolean;
  toggleKeyboardGamepad: () => void;
  cursorCaptured: boolean;
  cursorShape: RemoteCursorShape;
  immersive: boolean;
  mouseLocked: boolean;
  manualMouseLock: boolean;
  pointerLocked: boolean;
  pointerInside: boolean;
  cursorCss: string | undefined;
  toggleRequest: () => void;
  requestAdmin: () => void;
  cancelAdmin: () => void;
  exit: () => void;
  toggleImmersive: () => void;
  toggleManualMouseLock: () => void;
  setOverlayHovered: (hovered: boolean) => void;
  setOverlayMenuOpen: (open: boolean) => void;
  /** Asks the floating overlay to open or close its menu (from the release-focus shortcut). */
  overlayMenuRequest: OverlayMenuRequest | null;
}

export interface OverlayMenuRequest {
  open: boolean;
  seq: number;
}

function sameGamepadSnapshot(a: GamepadSnapshotState, b: GamepadSnapshotState): boolean {
  return (
    a.buttons === b.buttons &&
    a.leftTrigger === b.leftTrigger &&
    a.rightTrigger === b.rightTrigger &&
    a.thumbLx === b.thumbLx &&
    a.thumbLy === b.thumbLy &&
    a.thumbRx === b.thumbRx &&
    a.thumbRy === b.thumbRy
  );
}

const MOUSE_BUTTON_MAP: Record<number, RemoteMouseButton> = {
  0: 'left',
  1: 'middle',
  2: 'right',
  3: 'x1',
  4: 'x2',
};

// Minimal spacing avoids flooding sub-4ms USB bursts while dispatching initial
// and per-frame moves with zero artificial 22ms timer hold.
const MIN_MOVE_INTERVAL_MS = 4;

function isVideoInteractionTarget(target: EventTarget | null, container: HTMLElement | null): boolean {
  if (!(target instanceof Element) || !container) return false;
  if (!container.contains(target)) return false;
  return !target.closest(
    '.remote-control-floating-overlay, .remote-control-elevation-banner, .modal-backdrop, .modal-overlay, .chat-file-toasts',
  );
}

function isLocalDialogOpen(): boolean {
  return typeof document !== 'undefined' && Boolean(document.querySelector('.modal-overlay, [aria-modal="true"]'));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], .remote-control-floating-overlay, .remote-control-elevation-banner',
    ),
  );
}

function isTextInputElement(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, select, [contenteditable="true"]',
    ),
  );
}

export function useRemoteControl(
  containerRef: RefObject<HTMLElement | null>,
  videoRef: RefObject<HTMLVideoElement | null>,
  slotPeerId: string,
  eligible: boolean,
  viewerState: RemoteControlViewerState | undefined,
  cursorSync?: RemoteCursorSyncState,
  cursorImages?: Record<string, RemoteCursorImageAsset>,
): RemoteControlHookState {
  const claimantId = useId();
  const status: RemoteControlStatus = eligible && viewerState ? viewerState.status : 'idle';
  const active = status === 'active';
  const pending = status === 'pending';
  const adminEnabled = active && Boolean(viewerState?.adminEnabled);
  const adminRequestPending = active && !adminEnabled && Boolean(viewerState?.adminRequestPending);
  const hostBusy = active && Boolean(viewerState?.hostBusy || cursorSync?.hostBusy);
  const elevationBlocked =
    active && !adminEnabled && Boolean(viewerState?.elevationBlocked || cursorSync?.elevationBlocked);
  const mouseEnabled = Boolean(viewerState?.mouseEnabled);
  const keyboardEnabled = Boolean(viewerState?.keyboardEnabled);
  const gamepadEnabled = Boolean(viewerState?.gamepadEnabled ?? true);
  const cursorCaptured = Boolean(viewerState?.cursorCaptured);
  const cursorShape: RemoteCursorShape = viewerState?.cursorShape ?? 'default';
  const hostMouseLocked = Boolean(cursorSync?.active && cursorSync.mouseLocked);
  const keyboardPad = useKeyboardGamepad(slotPeerId, active, gamepadEnabled, keyboardEnabled);
  const keyboardPadMouse = keyboardPad.mouseStickActive;

  const [immersive, setImmersive] = useState(() =>
    status === 'active' ? (persistedImmersiveByPeer.get(slotPeerId) ?? false) : false,
  );
  const [mouseLockOverride, setMouseLockOverride] = useState<'auto' | 'locked' | 'unlocked'>('auto');
  const [overlayMenuOpen, setOverlayMenuOpen] = useState(false);
  const [overlayMenuRequest, setOverlayMenuRequest] = useState<OverlayMenuRequest | null>(null);
  const [pointerLocked, setPointerLocked] = useState(false);
  const [pointerInside, setPointerInside] = useState(false);
  const [containerHovered, setContainerHovered] = useState(false);
  const [overlayHovered, setOverlayHovered] = useState(false);
  const [holdingInput, setHoldingInput] = useState(false);
  const [textInputFocused, setTextInputFocused] = useState(() =>
    typeof document === 'undefined' ? false : isTextInputElement(document.activeElement),
  );
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document === 'undefined' ? true : document.hasFocus() && !document.hidden,
  );

  const manualMouseLock = mouseLockOverride === 'locked';
  const effectiveMouseLock = mouseLockOverride === 'locked' || (mouseLockOverride === 'auto' && hostMouseLocked);
  // The virtual pad steers a stick with relative mouse motion, which needs the lock even when the
  // host withholds mouse access; host priority does not apply because gamepad input bypasses it.
  const wantPointerLock =
    active &&
    ((!hostBusy && mouseEnabled) || keyboardPadMouse) &&
    windowFocused &&
    !overlayHovered &&
    !overlayMenuOpen &&
    effectiveMouseLock;

  const lastMoveSentRef = useRef(0);
  const lastSentPosRef = useRef<{ x: number; y: number } | null>(null);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const pendingDeltaRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const trailingMoveTimerRef = useRef<number | null>(null);
  const hadActiveInputRef = useRef(false);
  const heldButtonsRef = useRef(new Set<RemoteMouseButton>());
  const heldKeysRef = useRef(new Set<string>());
  const clipActiveRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const pointerInsideRef = useRef(false);
  const containerHoveredRef = useRef(false);
  const overlayHoveredRef = useRef(false);
  const overlayMenuOpenRef = useRef(false);
  const immersiveRef = useRef(immersive);
  const windowFocusedRef = useRef(windowFocused);
  const hostBusyRef = useRef(hostBusy);
  const mouseEnabledRef = useRef(mouseEnabled);
  const keyboardEnabledRef = useRef(keyboardEnabled);
  const hostMouseLockedRef = useRef(hostMouseLocked);
  const manualMouseLockRef = useRef(manualMouseLock);
  const wantPointerLockRef = useRef(wantPointerLock);
  const pointerLockedRef = useRef(pointerLocked);
  const programmaticUnlockRef = useRef(false);
  const lockPausedByEscapeRef = useRef(false);
  const rawLockDesiredRef = useRef(false);
  const rawLockGenRef = useRef(0);
  const rawPerfRef = useRef({ sent: 0, lastLogAt: 0 });
  const inputBindingsRef = useRef(loadInputBindings());

  useEffect(() => {
    inputBindingsRef.current = loadInputBindings();
    return subscribeInputBindings((cfg) => {
      inputBindingsRef.current = cfg;
    });
  }, []);

  pointerInsideRef.current = pointerInside;
  containerHoveredRef.current = containerHovered;
  overlayHoveredRef.current = overlayHovered;
  overlayMenuOpenRef.current = overlayMenuOpen;
  immersiveRef.current = immersive;
  windowFocusedRef.current = windowFocused;
  hostBusyRef.current = hostBusy;
  mouseEnabledRef.current = mouseEnabled;
  keyboardEnabledRef.current = keyboardEnabled;
  hostMouseLockedRef.current = hostMouseLocked;
  manualMouseLockRef.current = manualMouseLock;
  wantPointerLockRef.current = wantPointerLock;
  pointerLockedRef.current = pointerLocked;

  useEffect(() => {
    if (!hostMouseLocked && mouseLockOverride === 'unlocked') {
      setMouseLockOverride('auto');
    }
  }, [hostMouseLocked, mouseLockOverride]);

  const clearTrailingMoveTimer = useCallback(() => {
    if (trailingMoveTimerRef.current !== null) {
      window.clearTimeout(trailingMoveTimerRef.current);
      trailingMoveTimerRef.current = null;
    }
  }, []);

  const isMouseLockedNow = useCallback(() => {
    if (isTauri()) return pointerLockedRef.current;
    const container = containerRef.current;
    return Boolean(container && document.pointerLockElement === container);
  }, [containerRef]);

  const getVideoClientRect = useCallback(() => {
    const video = videoRef.current;
    if (!video) return null;
    const imageRect = streamPointerVideoRect(video.getBoundingClientRect(), video.videoWidth, video.videoHeight);
    if (!imageRect || imageRect.width < 2 || imageRect.height < 2) return null;
    return imageRect;
  }, [videoRef]);

  const tryAcquirePointerLock = useCallback(() => {
    const container = containerRef.current;
    if (!container || !wantPointerLockRef.current) return;

    if (isTauri()) {
      const imageRect = getVideoClientRect();
      if (!imageRect) return;
      const gen = ++rawLockGenRef.current;
      rawLockDesiredRef.current = true;
      void invoke<boolean>('set_remote_control_mouse_lock', {
        enabled: true,
        rect: imageRect,
      })
        .then((acquired) => {
          if (gen !== rawLockGenRef.current || !rawLockDesiredRef.current) {
            if (acquired) {
              void invoke('set_remote_control_mouse_lock', { enabled: false, rect: null }).catch(() => {});
            }
            return;
          }
          pointerLockedRef.current = acquired;
          setPointerLocked(acquired);
          if (acquired) {
            setPointerInside(true);
            clipActiveRef.current = false;
            lastSentPosRef.current = null;
          }
        })
        .catch(() => {});
      return;
    }

    if (lockPausedByEscapeRef.current || document.pointerLockElement === container) {
      return;
    }
    try {
      const req = (
        container as HTMLElement & {
          requestPointerLock?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void;
        }
      ).requestPointerLock?.({ unadjustedMovement: true });
      void Promise.resolve(req).catch(() => {
        if (!wantPointerLockRef.current || lockPausedByEscapeRef.current || document.pointerLockElement === container) {
          return;
        }
        try {
          void Promise.resolve(container.requestPointerLock?.()).catch(() => {});
        } catch {}
      });
    } catch {
      try {
        void Promise.resolve(container.requestPointerLock?.()).catch(() => {});
      } catch {}
    }
  }, [containerRef, getVideoClientRect]);

  const releasePointerLock = useCallback(() => {
    if (isTauri()) {
      const wasActiveOrDesired = rawLockDesiredRef.current || pointerLockedRef.current;
      rawLockDesiredRef.current = false;
      rawLockGenRef.current += 1;
      if (pointerLockedRef.current) {
        pointerLockedRef.current = false;
        setPointerLocked(false);
      }
      pendingDeltaRef.current = { x: 0, y: 0 };
      if (wasActiveOrDesired) {
        void invoke('set_remote_control_mouse_lock', { enabled: false, rect: null }).catch(() => {});
      }
      return;
    }
    const container = containerRef.current;
    if (!container || document.pointerLockElement !== container) return;
    programmaticUnlockRef.current = true;
    try {
      document.exitPointerLock?.();
    } catch {
      programmaticUnlockRef.current = false;
    }
  }, [containerRef]);

  const keyboardPadTranslatorRef = keyboardPad.translatorRef;
  const keyboardPadActiveRef = keyboardPad.activeRef;
  const keyboardPadMouseRef = keyboardPad.mouseStickActiveRef;
  const suppressPadMouseButtonRef = useRef<number | null>(null);

  const hasActiveHold = useCallback(
    () =>
      heldButtonsRef.current.size > 0 ||
      heldKeysRef.current.size > 0 ||
      (keyboardPadActiveRef.current && keyboardPadTranslatorRef.current.hasPressedInput()),
    [keyboardPadActiveRef, keyboardPadTranslatorRef],
  );

  const syncCursorClip = useCallback(
    (forceUnlock = false) => {
      if (!isTauri()) return;
      const isLocked = isMouseLockedNow();
      const shouldClip =
        !forceUnlock &&
        active &&
        !isLocked &&
        !hostBusyRef.current &&
        windowFocusedRef.current &&
        !document.hidden &&
        document.hasFocus() &&
        !overlayHoveredRef.current &&
        (heldButtonsRef.current.size > 0 || heldKeysRef.current.size > 0);
      if (!shouldClip) {
        if (clipActiveRef.current) {
          clipActiveRef.current = false;
          void invoke('set_remote_control_cursor_clip', { rect: null }).catch(() => {});
        }
        return;
      }
      const imageRect = getVideoClientRect();
      if (!imageRect) return;
      clipActiveRef.current = true;
      void invoke('set_remote_control_cursor_clip', { rect: imageRect }).catch(() => {});
    },
    [active, getVideoClientRect, isMouseLockedNow],
  );

  const updateHoldTracking = useCallback(
    (forceUnlock = false) => {
      const nextHolding = !forceUnlock && (heldButtonsRef.current.size > 0 || heldKeysRef.current.size > 0);
      setHoldingInput(nextHolding);
      syncCursorClip(forceUnlock);
    },
    [syncCursorClip],
  );

  const sendReleaseAll = useCallback(() => {
    heldButtonsRef.current.clear();
    heldKeysRef.current.clear();
    suppressPadMouseButtonRef.current = null;
    if (activePointerIdRef.current !== null && containerRef.current) {
      try {
        if (containerRef.current.hasPointerCapture(activePointerIdRef.current)) {
          containerRef.current.releasePointerCapture(activePointerIdRef.current);
        }
      } catch {}
      activePointerIdRef.current = null;
    }
    updateHoldTracking(true);
    pendingDeltaRef.current = { x: 0, y: 0 };
    if (!hadActiveInputRef.current) return;
    hadActiveInputRef.current = false;
    pendingMoveRef.current = null;
    clearTrailingMoveTimer();
    roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'releaseAll' });
  }, [clearTrailingMoveTimer, containerRef, slotPeerId, updateHoldTracking]);

  const toggleRequest = useCallback(() => {
    if (!eligible) return;
    roomService.remoteControl.toggleRemoteControlRequest(slotPeerId);
  }, [eligible, slotPeerId]);

  const requestAdmin = useCallback(() => {
    if (!active) return;
    roomService.remoteControl.requestRemoteControlElevation(slotPeerId);
  }, [active, slotPeerId]);

  const cancelAdmin = useCallback(() => {
    if (!active) return;
    roomService.remoteControl.cancelRemoteControlElevation(slotPeerId);
  }, [active, slotPeerId]);

  const exit = useCallback(() => {
    releasePointerLock();
    sendReleaseAll();
    persistedImmersiveByPeer.delete(slotPeerId);
    setImmersive(false);
    setMouseLockOverride('auto');
    setOverlayMenuOpen(false);
    setPointerInside(false);
    setOverlayHovered(false);
    roomService.remoteControl.stopRemoteControlViewer(slotPeerId);
  }, [releasePointerLock, sendReleaseAll, slotPeerId]);

  // Frees mouse, keyboard and virtual pad and opens the overlay so the UI can be used without
  // ending the session. The mouse stays free until the person clicks the stream again; pressing
  // the shortcut with the overlay open closes it.
  const releaseFocus = useCallback(() => {
    if (overlayMenuOpenRef.current) {
      setOverlayMenuRequest((prev) => ({ open: false, seq: (prev?.seq ?? 0) + 1 }));
      return;
    }
    // Set right away so keys pressed before the next render already stay local.
    overlayMenuOpenRef.current = true;
    lockPausedByEscapeRef.current = true;
    releasePointerLock();
    sendReleaseAll();
    keyboardPadTranslatorRef.current.reset();
    setPointerInside(false);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && containerRef.current?.contains(focused)) focused.blur();
    setOverlayMenuRequest((prev) => ({ open: true, seq: (prev?.seq ?? 0) + 1 }));
  }, [containerRef, keyboardPadTranslatorRef, releasePointerLock, sendReleaseAll]);

  const toggleImmersive = useCallback(() => {
    setImmersive((prev) => {
      const next = !prev;
      if (next) {
        persistedImmersiveByPeer.set(slotPeerId, true);
        containerRef.current?.focus({ preventScroll: true });
      } else {
        persistedImmersiveByPeer.delete(slotPeerId);
      }
      return next;
    });
  }, [containerRef, slotPeerId]);

  const toggleImmersiveRef = useRef(toggleImmersive);
  toggleImmersiveRef.current = toggleImmersive;
  const exitRef = useRef(exit);
  exitRef.current = exit;
  const releaseFocusRef = useRef(releaseFocus);
  releaseFocusRef.current = releaseFocus;

  const toggleManualMouseLock = useCallback(() => {
    setMouseLockOverride((prev) => {
      const currentlyEnabled = prev === 'locked' || (prev === 'auto' && hostMouseLockedRef.current);
      const nextMode: 'auto' | 'locked' | 'unlocked' = currentlyEnabled
        ? hostMouseLockedRef.current
          ? 'unlocked'
          : 'auto'
        : 'locked';
      const nextLocked = nextMode === 'locked';
      lockPausedByEscapeRef.current = false;
      manualMouseLockRef.current = nextLocked;
      if (nextLocked) {
        wantPointerLockRef.current =
          active &&
          ((!hostBusyRef.current && mouseEnabledRef.current) || keyboardPadMouseRef.current) &&
          windowFocusedRef.current;
        overlayMenuOpenRef.current = false;
        overlayHoveredRef.current = false;
        setOverlayMenuOpen(false);
        setOverlayHovered(false);
        setPointerInside(true);
        containerRef.current?.focus({ preventScroll: true });
        tryAcquirePointerLock();
      } else {
        wantPointerLockRef.current = false;
        releasePointerLock();
      }
      return nextMode;
    });
  }, [active, containerRef, releasePointerLock, tryAcquirePointerLock]);

  const toggleManualMouseLockRef = useRef(toggleManualMouseLock);
  toggleManualMouseLockRef.current = toggleManualMouseLock;

  // Reset local interactive state when leaving active mode or becoming ineligible.
  useEffect(() => {
    if (!active) {
      releasePointerLock();
      persistedImmersiveByPeer.delete(slotPeerId);
      setImmersive(false);
      setMouseLockOverride('auto');
      setOverlayMenuOpen(false);
      setPointerLocked(false);
      setPointerInside(false);
      setOverlayHovered(false);
      lockPausedByEscapeRef.current = false;
      heldButtonsRef.current.clear();
      heldKeysRef.current.clear();
      activePointerIdRef.current = null;
      setHoldingInput(false);
      hadActiveInputRef.current = false;
      pendingMoveRef.current = null;
      lastSentPosRef.current = null;
      pendingDeltaRef.current = { x: 0, y: 0 };
      clearTrailingMoveTimer();
      if (clipActiveRef.current && isTauri()) {
        clipActiveRef.current = false;
        void invoke('set_remote_control_cursor_clip', { rect: null }).catch(() => {});
      }
    }
  }, [active, clearTrailingMoveTimer, releasePointerLock]);

  useEffect(() => {
    if (!isTauri() || !active) return;
    let disposed = false;
    let unlistenDelta: (() => void) | undefined;
    let unlistenLost: (() => void) | undefined;

    void listen<RawMouseDeltaPayload>('remote-control-raw-delta', ({ payload }) => {
      if (
        payload &&
        !disposed &&
        pointerLockedRef.current &&
        keyboardPadMouseRef.current &&
        windowFocusedRef.current &&
        !document.hidden &&
        !overlayHoveredRef.current &&
        !overlayMenuOpenRef.current
      ) {
        // While the virtual pad owns the mouse, motion steers its stick instead of the host cursor.
        keyboardPadTranslatorRef.current.mouseDelta(payload.dx, payload.dy);
        return;
      }
      if (
        disposed ||
        !payload ||
        !pointerLockedRef.current ||
        hostBusyRef.current ||
        !mouseEnabledRef.current ||
        !windowFocusedRef.current ||
        document.hidden ||
        overlayHoveredRef.current ||
        overlayMenuOpenRef.current
      ) {
        return;
      }
      const dx = Number.isFinite(payload.dx) ? Math.trunc(payload.dx) : 0;
      const dy = Number.isFinite(payload.dy) ? Math.trunc(payload.dy) : 0;
      if (dx === 0 && dy === 0) return;
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'mouseDelta', dx, dy });
      const nowPerf = performance.now();
      rawPerfRef.current.sent += 1;
      if (nowPerf - rawPerfRef.current.lastLogAt >= 10000) {
        rawPerfRef.current.lastLogAt = nowPerf;
        logDiagnostic('INFO', 'remoteControl.rawDelta', 'Native raw mouse delta summary', {
          slotPeerId,
          rawMovesSent: rawPerfRef.current.sent,
        });
        rawPerfRef.current.sent = 0;
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenDelta = fn;
      })
      .catch(() => {});

    void listen('remote-control-raw-lock-lost', () => {
      if (disposed) return;
      rawLockDesiredRef.current = false;
      rawLockGenRef.current += 1;
      pointerLockedRef.current = false;
      setPointerLocked(false);
      pendingDeltaRef.current = { x: 0, y: 0 };
      if (!hostMouseLockedRef.current && manualMouseLockRef.current) {
        manualMouseLockRef.current = false;
        setMouseLockOverride('auto');
      }
      updateHoldTracking(true);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlistenLost = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenDelta?.();
      unlistenLost?.();
      releasePointerLock();
    };
  }, [active, releasePointerLock, slotPeerId, updateHoldTracking]);

  useEffect(() => {
    if (!isTauri() || !active || !pointerLocked || !wantPointerLock) return;
    const syncRect = () => {
      if (pointerLockedRef.current && wantPointerLockRef.current) {
        tryAcquirePointerLock();
      }
    };
    const video = videoRef.current;
    const ro = video && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncRect) : null;
    if (ro && video) ro.observe(video);
    window.addEventListener('resize', syncRect);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncRect);
    };
  }, [active, pointerLocked, tryAcquirePointerLock, videoRef, wantPointerLock]);

  useEffect(() => {
    if (isTauri()) return;
    const container = containerRef.current;
    if (!active || !container) return;
    const onPointerLockChange = () => {
      const lockedNow = document.pointerLockElement === container;
      pointerLockedRef.current = lockedNow;
      setPointerLocked(lockedNow);
      if (lockedNow) {
        lockPausedByEscapeRef.current = false;
        setPointerInside(true);
      } else {
        if (programmaticUnlockRef.current) {
          programmaticUnlockRef.current = false;
        } else {
          lockPausedByEscapeRef.current = true;
          if (!hostMouseLockedRef.current && manualMouseLockRef.current) {
            manualMouseLockRef.current = false;
            setMouseLockOverride('auto');
          }
        }
        pendingDeltaRef.current = { x: 0, y: 0 };
      }
      updateHoldTracking();
    };
    const onPointerLockError = () => {
      // Chromium rejects Pointer Lock outside a fresh user activation; next mousedown/keydown retries.
      pointerLockedRef.current = document.pointerLockElement === container;
      setPointerLocked(pointerLockedRef.current);
    };
    document.addEventListener('pointerlockchange', onPointerLockChange);
    document.addEventListener('pointerlockerror', onPointerLockError);
    return () => {
      document.removeEventListener('pointerlockchange', onPointerLockChange);
      document.removeEventListener('pointerlockerror', onPointerLockError);
      releasePointerLock();
    };
  }, [active, containerRef, releasePointerLock, updateHoldTracking]);

  useEffect(() => {
    if (!wantPointerLock) {
      if (!hostMouseLocked && !manualMouseLock) {
        lockPausedByEscapeRef.current = false;
      }
      releasePointerLock();
      return;
    }
    // Only take the mouse back while the person is on the stream: not after they released it
    // (Escape or the release-focus shortcut) until they click the stream again, and never while
    // a dialog such as Settings covers the app. Explicit toggles acquire the lock themselves.
    if (lockPausedByEscapeRef.current || isLocalDialogOpen()) return;
    if (pointerInsideRef.current || (!isTauri() && manualMouseLock)) {
      tryAcquirePointerLock();
    }
  }, [
    effectiveMouseLock,
    hostMouseLocked,
    manualMouseLock,
    releasePointerLock,
    tryAcquirePointerLock,
    wantPointerLock,
  ]);

  useEffect(() => {
    const syncTextFocus = () => {
      setTextInputFocused(isTextInputElement(document.activeElement));
    };
    document.addEventListener('focusin', syncTextFocus, true);
    document.addEventListener('focusout', syncTextFocus, true);
    return () => {
      document.removeEventListener('focusin', syncTextFocus, true);
      document.removeEventListener('focusout', syncTextFocus, true);
    };
  }, []);

  // Keep OS low-level immersive hook steady while active + immersive + (focused or hovering stream in focus mode).
  const hoverArmed = (containerHovered || pointerInside) && !overlayHovered;
  const hookLive = active && immersive && !overlayMenuOpen && !textInputFocused && (windowFocused || hoverArmed);
  useEffect(() => {
    if (!isTauri()) return;
    updateImmersiveHookClaimant(claimantId, hookLive, hookLive && hoverArmed);
  }, [claimantId, hookLive, hoverArmed]);

  useEffect(() => {
    if (!isTauri()) return;
    return () => {
      updateImmersiveHookClaimant(claimantId, false, false);
    };
  }, [claimantId]);

  useEffect(() => {
    if (!isTauri()) return;
    const nav = navigator as Navigator & {
      keyboard?: { lock?: (keys?: string[]) => Promise<void>; unlock?: () => void };
    };
    if ((hookLive || (active && windowFocused && pointerLocked)) && document.fullscreenElement) {
      void nav.keyboard?.lock?.(['Escape']).catch(() => {});
    } else {
      try {
        nav.keyboard?.unlock?.();
      } catch {}
    }
    return () => {
      try {
        nav.keyboard?.unlock?.();
      } catch {}
    };
  }, [active, hookLive, pointerLocked, windowFocused]);

  useEffect(() => {
    if (!active || !isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<ImmersiveKeyPayload>('remote-control-immersive-key', ({ payload }) => {
      if (disposed || !payload || isTextInputElement(document.activeElement)) {
        return;
      }
      if (payload.down && matchesShortcut(payload, inputBindingsRef.current.shortcuts.releaseRemoteControlFocus)) {
        releaseFocusRef.current();
        return;
      }
      if (overlayMenuOpenRef.current) return;
      const keyboardPadTranslator = keyboardPadTranslatorRef.current;
      if (keyboardPadActiveRef.current && keyboardPadTranslator.handlesKey(payload.code)) {
        // Gamepad input is independent of host keyboard permission and priority.
        if (!payload.down || immersive || pointerInside || containerHovered || hasActiveHold()) {
          keyboardPadTranslator.key(payload.code, payload.down);
        }
        return;
      }
      if (!keyboardEnabled || hostBusy) {
        return;
      }
      if (!immersive && !pointerInside && !containerHovered && !hasActiveHold()) {
        return;
      }
      if (payload.down && !isTextInputElement(document.activeElement)) {
        const shortcuts = inputBindingsRef.current.shortcuts;
        if (matchesShortcut(payload, shortcuts.toggleMouseLock)) {
          if (isMouseLockedNow()) sendReleaseAll();
          toggleManualMouseLockRef.current();
          return;
        }
        if (matchesShortcut(payload, shortcuts.toggleImmersive)) {
          toggleImmersiveRef.current();
          return;
        }
        if (matchesShortcut(payload, shortcuts.exitRemoteControl)) {
          exitRef.current();
          return;
        }
      }
      if (
        payload.down &&
        payload.altKey &&
        !heldKeysRef.current.has('AltLeft') &&
        !heldKeysRef.current.has('AltRight') &&
        payload.code !== 'AltLeft' &&
        payload.code !== 'AltRight'
      ) {
        heldKeysRef.current.add('AltLeft');
        updateHoldTracking();
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'key',
          vk: 0xa4,
          code: 'AltLeft',
          key: 'Alt',
          down: true,
          altKey: true,
        });
      }
      if (
        payload.down &&
        payload.ctrlKey &&
        !heldKeysRef.current.has('ControlLeft') &&
        !heldKeysRef.current.has('ControlRight') &&
        payload.code !== 'ControlLeft' &&
        payload.code !== 'ControlRight'
      ) {
        heldKeysRef.current.add('ControlLeft');
        updateHoldTracking();
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'key',
          vk: 0xa2,
          code: 'ControlLeft',
          key: 'Control',
          down: true,
          ctrlKey: true,
        });
      }
      if (
        payload.down &&
        payload.shiftKey &&
        !heldKeysRef.current.has('ShiftLeft') &&
        !heldKeysRef.current.has('ShiftRight') &&
        payload.code !== 'ShiftLeft' &&
        payload.code !== 'ShiftRight'
      ) {
        heldKeysRef.current.add('ShiftLeft');
        updateHoldTracking();
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'key',
          vk: 0xa0,
          code: 'ShiftLeft',
          key: 'Shift',
          down: true,
        });
      } else if (!payload.shiftKey && heldKeysRef.current.delete('ShiftLeft')) {
        updateHoldTracking();
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'key',
          vk: 0xa0,
          code: 'ShiftLeft',
          key: 'Shift',
          down: false,
        });
      }
      const mapped = resolveKeyRemapping(inputBindingsRef.current.keyRemaps, payload.code, payload.key, payload.vk);
      const codeKey = mapped.code || mapped.key;
      if (codeKey) {
        if (payload.down) {
          if (!heldKeysRef.current.has(codeKey)) {
            heldKeysRef.current.add(codeKey);
            updateHoldTracking();
          }
        } else if (heldKeysRef.current.delete(codeKey)) {
          updateHoldTracking();
        }
      }
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
        kind: 'key',
        vk: mapped.vk,
        code: mapped.code,
        key: mapped.key,
        down: payload.down,
        ctrlKey: payload.ctrlKey,
        altKey: payload.altKey,
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [
    active,
    containerHovered,
    hasActiveHold,
    hostBusy,
    immersive,
    keyboardEnabled,
    pointerInside,
    slotPeerId,
    updateHoldTracking,
  ]);

  useEffect(() => {
    if (
      hostBusy ||
      overlayHovered ||
      (!windowFocused && !(immersive && hoverArmed)) ||
      (!pointerInside && !hoverArmed && !hasActiveHold())
    ) {
      sendReleaseAll();
    }
  }, [hasActiveHold, hostBusy, hoverArmed, immersive, overlayHovered, pointerInside, sendReleaseAll, windowFocused]);

  // Reaching for the overlay or leaving the stream releases the virtual pad; host priority does not.
  useEffect(() => {
    if (overlayHovered || !windowFocused || (!pointerInside && !hoverArmed && !immersive && !hasActiveHold())) {
      keyboardPadTranslatorRef.current.reset();
    }
  }, [hasActiveHold, hoverArmed, immersive, keyboardPadTranslatorRef, overlayHovered, pointerInside, windowFocused]);

  // Gamepad forwarding: independent of host mouse/keyboard priority, lazy-plugged on first real input.
  useEffect(() => {
    if (!active || !gamepadEnabled) {
      const stale = activeGamepadsBySlotPeer.get(slotPeerId);
      if (stale && stale.size > 0) {
        for (const padIndex of stale) {
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'gamepadDisconnect', padIndex });
        }
        activeGamepadsBySlotPeer.delete(slotPeerId);
      }
      return;
    }

    let activated = activeGamepadsBySlotPeer.get(slotPeerId);
    if (!activated) {
      activated = new Set<number>();
      activeGamepadsBySlotPeer.set(slotPeerId, activated);
    }

    const neutralState: GamepadSnapshotState = {
      buttons: 0,
      leftTrigger: 0,
      rightTrigger: 0,
      thumbLx: 0,
      thumbLy: 0,
      thumbRx: 0,
      thumbRy: 0,
    };

    const sendNeutralAll = () => {
      for (const padIndex of activated!) {
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
          kind: 'gamepadState',
          padIndex,
          ...neutralState,
        });
      }
    };

    const handleGamepadDisconnected = (event: GamepadEvent) => {
      const idx = event.gamepad.index;
      if (activated!.delete(idx)) {
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'gamepadDisconnect', padIndex: idx });
      }
    };
    window.addEventListener('gamepaddisconnected', handleGamepadDisconnected);

    if (!windowFocused || textInputFocused || overlayMenuOpen) {
      // Key-up events are lost while unfocused, so the virtual pad starts clean on return.
      keyboardPadTranslatorRef.current.reset();
      sendNeutralAll();
      return () => {
        window.removeEventListener('gamepaddisconnected', handleGamepadDisconnected);
      };
    }

    const lastSentByPad = new Map<number, GamepadSnapshotState>();
    const handleRemoteGamepadRemoved = (event: Event) => {
      const detail = (event as CustomEvent<{ slotPeerId?: string; padIndex?: number }>).detail;
      if (!detail || detail.slotPeerId !== slotPeerId || typeof detail.padIndex !== 'number') {
        return;
      }
      activated!.delete(detail.padIndex);
      lastSentByPad.delete(detail.padIndex);
    };
    window.addEventListener('p2sharer:remote-gamepad-removed', handleRemoteGamepadRemoved);
    let rafId: number | null = null;
    let disposed = false;

    const poll = () => {
      if (disposed) return;
      const pads =
        typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function' ? navigator.getGamepads() : [];
      const bindingsConfig = inputBindingsRef.current;
      const presentIndices = new Set<number>();
      for (let i = 0; i < pads.length; i += 1) {
        const pad = pads[i];
        if (!pad || !pad.connected) continue;
        presentIndices.add(pad.index);
        const profile = resolveGamepadProfile(bindingsConfig, pad);
        if (!activated!.has(pad.index)) {
          if (!hasMeaningfulGamepadInput(pad, profile)) continue;
          activated!.add(pad.index);
        }
        const snap = readGamepadSnapshotState(pad, profile);
        const prev = lastSentByPad.get(pad.index);
        if (!prev || !sameGamepadSnapshot(prev, snap)) {
          lastSentByPad.set(pad.index, snap);
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
            kind: 'gamepadState',
            padIndex: pad.index,
            ...snap,
          });
        }
      }
      // The keyboard pad is a separate controller, so it plugs in beside any physical pad and
      // stays plugged while enabled; switching it off unplugs it through the loop below.
      if (keyboardPadActiveRef.current) {
        const snap = keyboardPadTranslatorRef.current.snapshot(performance.now());
        if (activated!.has(KEYBOARD_GAMEPAD_PAD_INDEX) || !isNeutralKeyboardGamepadState(snap)) {
          activated!.add(KEYBOARD_GAMEPAD_PAD_INDEX);
          presentIndices.add(KEYBOARD_GAMEPAD_PAD_INDEX);
          const prev = lastSentByPad.get(KEYBOARD_GAMEPAD_PAD_INDEX);
          if (!prev || !sameGamepadSnapshot(prev, snap)) {
            lastSentByPad.set(KEYBOARD_GAMEPAD_PAD_INDEX, snap);
            roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
              kind: 'gamepadState',
              padIndex: KEYBOARD_GAMEPAD_PAD_INDEX,
              ...snap,
            });
          }
        }
      }
      for (const knownIdx of [...activated!]) {
        if (!presentIndices.has(knownIdx)) {
          activated!.delete(knownIdx);
          lastSentByPad.delete(knownIdx);
          roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
            kind: 'gamepadDisconnect',
            padIndex: knownIdx,
          });
        }
      }
      rafId = window.requestAnimationFrame(poll);
    };

    rafId = window.requestAnimationFrame(poll);
    return () => {
      disposed = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener('gamepaddisconnected', handleGamepadDisconnected);
      window.removeEventListener('p2sharer:remote-gamepad-removed', handleRemoteGamepadRemoved);
    };
  }, [active, gamepadEnabled, overlayMenuOpen, slotPeerId, textInputFocused, windowFocused]);

  // Pointer + keyboard forwarding over the watched video area.
  useEffect(() => {
    const container = containerRef.current;
    const video = videoRef.current;
    if (!active || !container || !video) return;

    container.classList.add('is-remote-control-active');
    video.classList.add('is-remote-control-active');
    const hadTabIndex = container.hasAttribute('tabindex');
    if (!hadTabIndex) container.tabIndex = -1;

    let perfMovesSent = 0;
    let perfMovesCoalesced = 0;
    let perfLastLogAt = performance.now();

    const maybeLogInputPerf = (nowPerf: number) => {
      if (nowPerf - perfLastLogAt < 10000) return;
      perfLastLogAt = nowPerf;
      if (perfMovesSent + perfMovesCoalesced === 0) return;
      logDiagnostic('INFO', 'remoteControl.inputPerf', 'Viewer pointer pacing summary', {
        slotPeerId,
        movesSent: perfMovesSent,
        movesCoalesced: perfMovesCoalesced,
      });
      perfMovesSent = 0;
      perfMovesCoalesced = 0;
    };

    const flushPendingDelta = () => {
      clearTrailingMoveTimer();
      const dx = Math.trunc(pendingDeltaRef.current.x);
      const dy = Math.trunc(pendingDeltaRef.current.y);
      if (dx === 0 && dy === 0) return;
      pendingDeltaRef.current.x -= dx;
      pendingDeltaRef.current.y -= dy;
      const now = performance.now();
      lastMoveSentRef.current = now;
      hadActiveInputRef.current = true;
      perfMovesSent += 1;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'mouseDelta', dx, dy });
      maybeLogInputPerf(now);
    };

    const flushPendingMove = () => {
      clearTrailingMoveTimer();
      if (isMouseLockedNow()) {
        if (!isTauri()) flushPendingDelta();
        return;
      }
      const next = pendingMoveRef.current;
      if (!next) return;
      pendingMoveRef.current = null;
      lastSentPosRef.current = next;
      const now = performance.now();
      lastMoveSentRef.current = now;
      hadActiveInputRef.current = true;
      perfMovesSent += 1;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'mouseMove', x: next.x, y: next.y });
      maybeLogInputPerf(now);
    };

    const getPos = (clientX: number, clientY: number) =>
      streamPointerPosition(video.getBoundingClientRect(), video.videoWidth, video.videoHeight, clientX, clientY);

    const getClampedPos = (clientX: number, clientY: number) =>
      streamPointerClampedPosition(
        video.getBoundingClientRect(),
        video.videoWidth,
        video.videoHeight,
        clientX,
        clientY,
      );

    const clearStuckOverlayHover = (target: EventTarget | null) => {
      if (overlayHoveredRef.current && isVideoInteractionTarget(target, container)) {
        overlayHoveredRef.current = false;
        setOverlayHovered(false);
      }
    };

    const syncLiveFocus = () => {
      const focused = !document.hidden && document.hasFocus();
      if (focused !== windowFocusedRef.current) {
        windowFocusedRef.current = focused;
        setWindowFocused(focused);
      }
      return focused;
    };

    const handlePointerDown = (event: PointerEvent) => {
      syncLiveFocus();
      clearStuckOverlayHover(event.target);
      if (isMouseLockedNow()) {
        if (wantPointerLockRef.current) lockPausedByEscapeRef.current = false;
        return;
      }
      if (!isVideoInteractionTarget(event.target, container) || overlayHoveredRef.current) return;
      if (!getPos(event.clientX, event.clientY)) return;
      if (keyboardPadMouseRef.current && !wantPointerLockRef.current) {
        // With the mouse steering a stick, a click on the stream captures the mouse; that click
        // itself must not also press the trigger bound to the same button.
        suppressPadMouseButtonRef.current = event.button;
        toggleManualMouseLockRef.current();
        return;
      }
      if (wantPointerLockRef.current) {
        lockPausedByEscapeRef.current = false;
        tryAcquirePointerLock();
        if (isMouseLockedNow()) return;
      }
      activePointerIdRef.current = event.pointerId;
      try {
        container.setPointerCapture(event.pointerId);
      } catch {}
    };

    const handlePointerMove = (event: PointerEvent) => {
      const liveFocused = syncLiveFocus();
      const onCard = !document.hidden && isVideoInteractionTarget(event.target, container);
      const nextCardHovered = onCard && !overlayHoveredRef.current;
      if (nextCardHovered !== containerHoveredRef.current) {
        containerHoveredRef.current = nextCardHovered;
        setContainerHovered(nextCardHovered);
      }
      if (isMouseLockedNow()) {
        // On Tauri Windows, WM_INPUT delivers hardware raw deltas independently of DOM pointermove.
        if (isTauri()) return;
        if (!liveFocused || document.hidden) return;
        if (!pointerInsideRef.current) setPointerInside(true);
        const dx = Number.isFinite(event.movementX) ? event.movementX : 0;
        const dy = Number.isFinite(event.movementY) ? event.movementY : 0;
        if (keyboardPadMouseRef.current && !overlayHoveredRef.current) {
          keyboardPadTranslatorRef.current.mouseDelta(dx, dy);
          return;
        }
        if (hostBusyRef.current || !mouseEnabledRef.current || overlayHoveredRef.current) return;
        if (dx === 0 && dy === 0) return;
        pendingDeltaRef.current.x += dx;
        pendingDeltaRef.current.y += dy;
        const now = performance.now();
        if (now - lastMoveSentRef.current >= MIN_MOVE_INTERVAL_MS) {
          flushPendingDelta();
        } else {
          perfMovesCoalesced += 1;
          if (trailingMoveTimerRef.current === null) {
            trailingMoveTimerRef.current = window.setTimeout(flushPendingDelta, MIN_MOVE_INTERVAL_MS);
          }
        }
        return;
      }

      const holding = hasActiveHold();
      if (!holding) {
        clearStuckOverlayHover(event.target);
        if (!isVideoInteractionTarget(event.target, container) || document.hidden || overlayHoveredRef.current) {
          if (pointerInsideRef.current) setPointerInside(false);
          return;
        }
      } else if (!liveFocused) {
        return;
      }

      const pos = holding ? getClampedPos(event.clientX, event.clientY) : getPos(event.clientX, event.clientY);
      if (!pos) {
        if (!holding && pointerInsideRef.current) setPointerInside(false);
        return;
      }
      if (!pointerInsideRef.current) setPointerInside(true);
      if (isTauri() && wantPointerLockRef.current) {
        tryAcquirePointerLock();
      }
      if (hostBusyRef.current || !mouseEnabledRef.current) return;
      const lastSent = lastSentPosRef.current;
      if (lastSent && pos.x === lastSent.x && pos.y === lastSent.y) {
        return;
      }
      const now = performance.now();
      const elapsed = now - lastMoveSentRef.current;
      if (elapsed >= MIN_MOVE_INTERVAL_MS) {
        clearTrailingMoveTimer();
        pendingMoveRef.current = null;
        lastSentPosRef.current = pos;
        lastMoveSentRef.current = now;
        hadActiveInputRef.current = true;
        perfMovesSent += 1;
        roomService.remoteControl.sendRemoteControlInput(slotPeerId, { kind: 'mouseMove', x: pos.x, y: pos.y });
        maybeLogInputPerf(now);
      } else {
        pendingMoveRef.current = pos;
        perfMovesCoalesced += 1;
        if (trailingMoveTimerRef.current === null) {
          trailingMoveTimerRef.current = window.setTimeout(flushPendingMove, MIN_MOVE_INTERVAL_MS);
        }
      }
    };

    const handlePointerLeave = () => {
      setContainerHovered(false);
      if (isMouseLockedNow() || hasActiveHold()) return;
      if (pointerInsideRef.current) setPointerInside(false);
      sendReleaseAll();
    };

    const handleMouseDown = (event: MouseEvent) => {
      syncLiveFocus();
      clearStuckOverlayHover(event.target);
      const locked = isMouseLockedNow();
      if (!locked && (!isVideoInteractionTarget(event.target, container) || overlayHoveredRef.current)) return;
      const pos = locked ? null : getPos(event.clientX, event.clientY);
      if (!locked && !pos) return;
      if (!locked && wantPointerLockRef.current) {
        lockPausedByEscapeRef.current = false;
        tryAcquirePointerLock();
      }
      event.preventDefault();
      event.stopPropagation();
      container.focus({ preventScroll: true });
      if (!pointerInsideRef.current) setPointerInside(true);
      if (keyboardPadActiveRef.current && keyboardPadTranslatorRef.current.handlesMouseButton(event.button)) {
        if (suppressPadMouseButtonRef.current === event.button) return;
        keyboardPadTranslatorRef.current.mouseButton(event.button, true);
        return;
      }
      if (hostBusyRef.current || !mouseEnabledRef.current) return;
      const button = MOUSE_BUTTON_MAP[event.button];
      if (!button) return;
      flushPendingMove();
      heldButtonsRef.current.add(button);
      updateHoldTracking();
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
        kind: 'mouseButton',
        button,
        down: true,
        ...(pos && !isMouseLockedNow() ? { x: pos.x, y: pos.y } : {}),
      });
    };

    const handleMouseUp = (event: MouseEvent) => {
      clearStuckOverlayHover(event.target);
      if (suppressPadMouseButtonRef.current === event.button) {
        suppressPadMouseButtonRef.current = null;
        return;
      }
      if (keyboardPadTranslatorRef.current.isMouseButtonPressed(event.button)) {
        keyboardPadTranslatorRef.current.mouseButton(event.button, false);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const locked = isMouseLockedNow();
      const button = MOUSE_BUTTON_MAP[event.button];
      const wasHeld = button ? heldButtonsRef.current.delete(button) : false;
      if (wasHeld) {
        if (heldButtonsRef.current.size === 0 && activePointerIdRef.current !== null) {
          try {
            if (container.hasPointerCapture(activePointerIdRef.current)) {
              container.releasePointerCapture(activePointerIdRef.current);
            }
          } catch {}
          activePointerIdRef.current = null;
        }
        updateHoldTracking();
      }
      const insideTarget = locked || (isVideoInteractionTarget(event.target, container) && !overlayHoveredRef.current);
      if (!wasHeld && !insideTarget) return;
      if (!button || hostBusyRef.current || !mouseEnabledRef.current) return;
      const pos = locked
        ? null
        : wasHeld
          ? getClampedPos(event.clientX, event.clientY)
          : getPos(event.clientX, event.clientY);
      if (!locked && !insideTarget && !getPos(event.clientX, event.clientY) && !hasActiveHold()) {
        setPointerInside(false);
      }
      event.preventDefault();
      event.stopPropagation();
      flushPendingMove();
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
        kind: 'mouseButton',
        button,
        down: false,
        ...(pos ? { x: pos.x, y: pos.y } : {}),
      });
    };

    const handleContextMenu = (event: MouseEvent) => {
      const locked = isMouseLockedNow();
      if (!locked && !isVideoInteractionTarget(event.target, container) && !hasActiveHold()) return;
      if (!locked && overlayHoveredRef.current && !hasActiveHold()) return;
      event.preventDefault();
      event.stopPropagation();
    };

    const handleWheel = (event: WheelEvent) => {
      syncLiveFocus();
      clearStuckOverlayHover(event.target);
      const locked = isMouseLockedNow();
      if (!locked && (!isVideoInteractionTarget(event.target, container) || overlayHoveredRef.current)) return;
      const pos = locked ? null : getPos(event.clientX, event.clientY);
      if (!locked && !pos) return;
      event.preventDefault();
      event.stopPropagation();
      if (hostBusyRef.current || !mouseEnabledRef.current) return;
      const multiplier = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? 400 : 1;
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
        kind: 'mouseWheel',
        deltaX: event.deltaX * multiplier,
        deltaY: event.deltaY * multiplier,
        ...(pos ? { x: pos.x, y: pos.y } : {}),
      });
    };

    const handleKey = (event: KeyboardEvent, down: boolean) => {
      const bindingsConfig = inputBindingsRef.current;
      const mapped = resolveKeyRemapping(bindingsConfig.keyRemaps, event.code, event.key);
      const codeKey = mapped.code || mapped.key;
      const wasHeld = !down && codeKey ? heldKeysRef.current.has(codeKey) : false;
      const liveFocused = syncLiveFocus();
      // The escape hatch works whatever the host allows and wherever the pointer is.
      if (
        down &&
        !event.repeat &&
        !isTextInputElement(event.target) &&
        matchesShortcut(event, bindingsConfig.shortcuts.releaseRemoteControlFocus)
      ) {
        event.preventDefault();
        event.stopPropagation();
        releaseFocusRef.current();
        return;
      }
      // With the overlay open, keys belong to the local UI, not the host or the virtual pad.
      if (overlayMenuOpenRef.current) return;
      if (
        down &&
        !event.repeat &&
        liveFocused &&
        !isTextInputElement(event.target) &&
        (isMouseLockedNow() || pointerInsideRef.current || immersiveRef.current)
      ) {
        const shortcuts = bindingsConfig.shortcuts;
        if (matchesShortcut(event, shortcuts.toggleMouseLock)) {
          event.preventDefault();
          event.stopPropagation();
          if (isMouseLockedNow()) {
            sendReleaseAll();
          }
          toggleManualMouseLock();
          return;
        }
        if (matchesShortcut(event, shortcuts.toggleImmersive)) {
          event.preventDefault();
          event.stopPropagation();
          toggleImmersiveRef.current();
          return;
        }
        if (matchesShortcut(event, shortcuts.exitRemoteControl)) {
          event.preventDefault();
          event.stopPropagation();
          exitRef.current();
          return;
        }
      }
      const keyboardPadTranslator = keyboardPadTranslatorRef.current;
      if (keyboardPadActiveRef.current && keyboardPadTranslator.handlesKey(event.code)) {
        // Physical keys bound to the virtual pad never reach the host keyboard.
        if (!down) {
          if (keyboardPadTranslator.key(event.code, false)) {
            event.preventDefault();
            event.stopPropagation();
          }
          return;
        }
        const inScope =
          liveFocused &&
          (immersiveRef.current ? !isTextInputElement(event.target) : !isEditableTarget(event.target)) &&
          (isMouseLockedNow() || pointerInsideRef.current || hasActiveHold() || immersiveRef.current) &&
          !(overlayHoveredRef.current && !immersiveRef.current && !hasActiveHold() && !isMouseLockedNow());
        if (!inScope) return;
        event.preventDefault();
        event.stopPropagation();
        keyboardPadTranslator.key(event.code, true);
        return;
      }
      if (!keyboardEnabledRef.current || hostBusyRef.current || !liveFocused) {
        return;
      }
      if (!wasHeld) {
        const allowScope =
          isMouseLockedNow() ||
          pointerInsideRef.current ||
          hasActiveHold() ||
          (immersiveRef.current && !isTextInputElement(event.target));
        if (
          !allowScope ||
          (overlayHoveredRef.current && !immersiveRef.current && !hasActiveHold() && !isMouseLockedNow())
        ) {
          return;
        }
        if (immersiveRef.current ? isTextInputElement(event.target) : isEditableTarget(event.target)) {
          return;
        }
      }
      event.preventDefault();
      event.stopPropagation();
      if (
        down &&
        mapped.code !== 'Escape' &&
        wantPointerLockRef.current &&
        !lockPausedByEscapeRef.current &&
        !isMouseLockedNow() &&
        !isEditableTarget(event.target)
      ) {
        tryAcquirePointerLock();
      }
      if (codeKey) {
        if (down) {
          if (!heldKeysRef.current.has(codeKey)) {
            heldKeysRef.current.add(codeKey);
            updateHoldTracking();
          }
        } else if (heldKeysRef.current.delete(codeKey)) {
          updateHoldTracking();
        }
      }
      hadActiveInputRef.current = true;
      roomService.remoteControl.sendRemoteControlInput(slotPeerId, {
        kind: 'key',
        code: mapped.code,
        key: mapped.key,
        down,
        repeat: event.repeat,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      });
    };

    const onKeyDown = (event: KeyboardEvent) => handleKey(event, true);
    const onKeyUp = (event: KeyboardEvent) => handleKey(event, false);

    const onBlur = () => {
      setWindowFocused(false);
      setContainerHovered(false);
      setPointerInside(false);
      releasePointerLock();
      sendReleaseAll();
    };
    const onFocus = () => {
      setWindowFocused(!document.hidden);
    };
    const onVisibilityChange = () => {
      const visible = !document.hidden && document.hasFocus();
      setWindowFocused(visible);
      if (!visible) {
        setContainerHovered(false);
        setPointerInside(false);
        releasePointerLock();
        sendReleaseAll();
      }
    };

    container.addEventListener('pointerdown', handlePointerDown);
    container.addEventListener('pointerrawupdate', handlePointerMove as EventListener);
    container.addEventListener('pointermove', handlePointerMove);
    container.addEventListener('pointerleave', handlePointerLeave);
    container.addEventListener('mousedown', handleMouseDown, { capture: true });
    window.addEventListener('mouseup', handleMouseUp, { capture: true });
    container.addEventListener('contextmenu', handleContextMenu, { capture: true });
    container.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('keyup', onKeyUp, { capture: true });
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearTrailingMoveTimer();
      setContainerHovered(false);
      setPointerInside(false);
      container.classList.remove('is-remote-control-active');
      video.classList.remove('is-remote-control-active');
      if (!hadTabIndex) container.removeAttribute('tabindex');
      container.removeEventListener('pointerdown', handlePointerDown);
      container.removeEventListener('pointerrawupdate', handlePointerMove as EventListener);
      container.removeEventListener('pointermove', handlePointerMove);
      container.removeEventListener('pointerleave', handlePointerLeave);
      container.removeEventListener('mousedown', handleMouseDown, { capture: true });
      window.removeEventListener('mouseup', handleMouseUp, { capture: true });
      container.removeEventListener('contextmenu', handleContextMenu, { capture: true });
      container.removeEventListener('wheel', handleWheel, { capture: true });
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', onKeyUp, { capture: true });
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      releasePointerLock();
      sendReleaseAll();
    };
  }, [
    active,
    clearTrailingMoveTimer,
    containerRef,
    hasActiveHold,
    isMouseLockedNow,
    releasePointerLock,
    sendReleaseAll,
    slotPeerId,
    toggleManualMouseLock,
    tryAcquirePointerLock,
    updateHoldTracking,
    videoRef,
  ]);

  const activeImageId = cursorSync?.imageId || '';
  const activeCursorAsset = activeImageId ? cursorImages?.[activeImageId] : undefined;
  const resolvedCursorShape = cursorSync?.active ? cursorSync.cursorShape : cursorShape;
  const cssCursorValue = useMemo(() => {
    if (!activeCursorAsset) return resolvedCursorShape;
    return `url("${activeCursorAsset.dataUrl}") ${activeCursorAsset.hotX} ${activeCursorAsset.hotY}, ${resolvedCursorShape}`;
  }, [activeCursorAsset, resolvedCursorShape]);

  const cursorCss =
    active && pointerLocked && keyboardPadMouse && !overlayHovered && !overlayMenuOpen
      ? 'none'
      : active && !hostBusy && !overlayHovered && !overlayMenuOpen && mouseEnabled
        ? pointerLocked
          ? 'none'
          : pointerInside || holdingInput
            ? cssCursorValue
            : undefined
        : undefined;

  return {
    status,
    pending,
    active,
    hostBusy,
    elevationBlocked,
    adminEnabled,
    adminRequestPending,
    mouseEnabled,
    keyboardEnabled,
    gamepadEnabled,
    keyboardGamepadActive: keyboardPad.active,
    mouseLockAvailable: mouseEnabled || keyboardPadMouse,
    toggleKeyboardGamepad: keyboardPad.toggle,
    cursorCaptured,
    cursorShape: resolvedCursorShape,
    immersive,
    mouseLocked: effectiveMouseLock || pointerLocked,
    manualMouseLock,
    pointerLocked,
    pointerInside,
    cursorCss,
    toggleRequest,
    requestAdmin,
    cancelAdmin,
    exit,
    toggleImmersive,
    toggleManualMouseLock,
    setOverlayHovered,
    setOverlayMenuOpen,
    overlayMenuRequest,
  };
}
