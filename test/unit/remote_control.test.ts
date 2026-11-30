import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createIdleViewerState,
  decodeRemoteControlBinaryInput,
  decodeRemoteControlCursorSync,
  encodeRemoteControlBinaryInput,
  encodeRemoteControlCursorSync,
  hasMeaningfulGamepadInput,
  isRemoteControlBinaryFrame,
  normalizeCursorShape,
  readGamepadSnapshotState,
  validRemoteControlClientPacket,
  validRemoteControlHostPacket,
  type RemoteControlHostPacket,
  type RemoteInputEvent,
} from '../../src/core/stream/remote_control.ts';
import { RemoteControlHostManager } from '../../src/services/remote_control_receiver.ts';
import {
  createDefaultGamepadProfile,
  createDefaultInputBindings,
  GAMEPAD_DEFAULT_PROFILE_ID,
  resolveGamepadProfile,
  detectGamepadCapture,
  matchesShortcut,
  resolveKeyRemapping,
} from '../../src/core/ui/input_bindings.ts';
import { ToastManager } from '../../src/core/ui/toast_manager.ts';
import { RemoteControlActivityTracker } from '../../src/core/stream/remote_control_activity.ts';

test('validRemoteControlClientPacket and validRemoteControlHostPacket validate bounds and schemas', () => {
  assert.equal(validRemoteControlClientPacket({ type: 'request', mediaId: 'screen-1' }), true);
  assert.equal(validRemoteControlClientPacket({ type: 'cancel', mediaId: 'screen-1' }), true);
  assert.equal(validRemoteControlClientPacket({ type: 'release', mediaId: 'screen-1' }), true);
  assert.equal(
    validRemoteControlClientPacket({
      type: 'input',
      mediaId: 'screen-1',
      event: { kind: 'mouseMove', x: 0.5, y: 0.25 },
    }),
    true,
  );
  assert.equal(
    validRemoteControlClientPacket({
      type: 'input',
      mediaId: 'screen-1',
      event: { kind: 'mouseMove', x: 1.5, y: 0.25 },
    }),
    false,
  );
  assert.equal(
    validRemoteControlClientPacket({
      type: 'input',
      mediaId: 'screen-1',
      event: { kind: 'mouseWheel', deltaX: 0, deltaY: Number.NaN },
    }),
    false,
  );
  assert.equal(validRemoteControlClientPacket({ type: 'request', mediaId: '' }), false);

  assert.equal(
    validRemoteControlHostPacket({
      type: 'accept',
      mediaId: 'screen-1',
      mouseEnabled: true,
      keyboardEnabled: false,
      cursorCaptured: true,
      hostBusy: false,
      cursorShape: 'pointer',
    }),
    true,
  );
  assert.equal(
    validRemoteControlHostPacket({
      type: 'state',
      mediaId: 'screen-1',
      mouseEnabled: true,
      keyboardEnabled: true,
      cursorCaptured: true,
      hostBusy: true,
      cursorShape: 'invalid-shape',
    }),
    false,
  );
  assert.equal(normalizeCursorShape('text'), 'text');
  assert.equal(normalizeCursorShape('unknown'), 'default');
  assert.equal(createIdleViewerState('screen-1', 'peer-a').status, 'idle');
});

test('RemoteControlHostManager manages consent, multi-controllers, permissions, and host priority', async () => {
  const sent: Array<{ peerId: string; packet: RemoteControlHostPacket }> = [];
  const monitorCalls: boolean[] = [];
  const applied: Array<{ controllerId: string; sessionId: string | undefined; event: RemoteInputEvent }> = [];
  const released: Array<string | undefined> = [];
  let changeCount = 0;

  const manager = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: (mediaId) => (mediaId === 'screen-1' ? { sessionId: 'sess-1', cursorCaptured: true } : null),
    sendToPeer: (peerId, packet) => sent.push({ peerId, packet }),
    setMonitorActive: (active) => monitorCalls.push(active),
    applyInput: async (controllerId, sessionId, event) => {
      applied.push({ controllerId, sessionId, event });
      return { accepted: true, hostBusy: false };
    },
    releaseInputs: (controllerId) => released.push(controllerId),
    onChange: () => {
      changeCount++;
    },
  });

  // 1. Request and cancel before host responds
  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-a');
  assert.equal(manager.getRequests().length, 1);
  manager.receiveClientPacket({ type: 'cancel', mediaId: 'screen-1' }, 'peer-a');
  assert.equal(manager.getRequests().length, 0);

  // 2. Two peers request: peer-a accepted, peer-b accepted (multi-controller), peer-c declined
  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-a');
  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-b');
  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-c');

  manager.answerRequest('peer-a:screen-1', true);
  manager.answerRequest('peer-b:screen-1', true);
  manager.answerRequest('peer-c:screen-1', false);

  assert.deepEqual(monitorCalls, [true]);
  assert.equal(manager.getControllers().length, 2);
  assert.equal(sent.find((entry) => entry.peerId === 'peer-c')?.packet.type, 'decline');
  assert.equal(sent.find((entry) => entry.peerId === 'peer-a')?.packet.type, 'accept');

  // 3. Per-controller permission enforcement (disable mouse for peer-a)
  manager.setControllerPermissions('peer-a', 'screen-1', { mouseEnabled: false });
  assert.equal(released.includes('peer-a:screen-1'), true);

  manager.receiveClientPacket(
    { type: 'input', mediaId: 'screen-1', event: { kind: 'mouseMove', x: 0.4, y: 0.4 } },
    'peer-a',
  );
  manager.receiveClientPacket(
    { type: 'input', mediaId: 'screen-1', event: { kind: 'key', code: 'KeyA', key: 'a', down: true } },
    'peer-a',
  );
  await Promise.resolve();

  assert.equal(applied.length, 1);
  assert.equal(applied[0].controllerId, 'peer-a:screen-1');
  assert.equal(applied[0].event.kind, 'key');

  // 4. Host priority & cursor shape propagate to all active controllers
  manager.setHostPriorityState(true, 'text');
  assert.equal(manager.isHostBusy(), true);
  const stateUpdates = sent.filter((entry) => entry.packet.type === 'state' && entry.packet.hostBusy);
  assert.equal(stateUpdates.length, 2);

  // 5. Revoking and peer disconnect drop controllers and deactivate monitor when empty
  manager.revokeController('peer-a', 'screen-1');
  assert.equal(manager.getControllers().length, 1);
  assert.deepEqual(monitorCalls, [true]);

  manager.forgetPeer('peer-b');
  assert.equal(manager.getControllers().length, 0);
  assert.deepEqual(monitorCalls, [true, false]);
  assert.ok(changeCount > 0);
});

test('encodeRemoteControlBinaryInput and decodeRemoteControlBinaryInput roundtrip events and reject malformed frames', () => {
  const samples: RemoteInputEvent[] = [
    { kind: 'mouseMove', x: 0.25, y: 0.75 },
    { kind: 'mouseDelta', dx: -45, dy: 120 },
    { kind: 'mouseButton', button: 'right', down: true, x: 0.5, y: 0.5 },
    { kind: 'mouseButton', button: 'x1', down: false },
    { kind: 'mouseWheel', deltaX: -12.5, deltaY: 120, x: 0.125, y: 0.875 },
    { kind: 'key', code: 'KeyW', key: 'w', down: true, repeat: true, ctrlKey: true, vk: 87 },
    { kind: 'releaseAll' },
  ];

  samples.forEach((event, index) => {
    const encoded = encodeRemoteControlBinaryInput('screen-1', event, index + 1);
    assert.ok(encoded instanceof Uint8Array);
    assert.equal(isRemoteControlBinaryFrame(encoded), true);
    const decoded = decodeRemoteControlBinaryInput(encoded);
    assert.ok(decoded);
    assert.equal(decoded.mediaId, 'screen-1');
    assert.equal(decoded.seq, index + 1);
    assert.equal(decoded.event.kind, event.kind);
    if (event.kind === 'mouseDelta' && decoded.event.kind === 'mouseDelta') {
      assert.equal(decoded.event.dx, -45);
      assert.equal(decoded.event.dy, 120);
    }
    if (event.kind === 'key' && decoded.event.kind === 'key') {
      assert.equal(decoded.event.code, 'KeyW');
      assert.equal(decoded.event.vk, 87);
      assert.equal(decoded.event.ctrlKey, true);
      assert.equal(decoded.event.repeat, true);
    }
  });

  // Malformed or truncated buffers are rejected cleanly
  assert.equal(decodeRemoteControlBinaryInput(new Uint8Array([0x00, 0x05, 0x7b])), null);
  assert.equal(decodeRemoteControlBinaryInput(new Uint8Array([0x52, 0x43, 0x01, 1, 2, 65, 66, 0, 0, 0, 1])), null);
  assert.equal(encodeRemoteControlBinaryInput('', { kind: 'releaseAll' }), null);

  const cursorPacket: Extract<RemoteControlHostPacket, { type: 'cursorSync' }> = {
    type: 'cursorSync',
    mediaId: 'screen-1',
    active: true,
    visible: true,
    x: 0.375,
    y: 0.625,
    cursorShape: 'pointer',
    imageId: '0123456789abcdef',
    mouseLocked: true,
    hostBusy: false,
    actorPeerId: 'peer-a',
    embeddedInVideo: false,
  };
  assert.equal(validRemoteControlHostPacket(cursorPacket), true);
  assert.equal(
    validRemoteControlHostPacket({
      type: 'cursorImage',
      mediaId: 'screen-1',
      imageId: '0123456789abcdef',
      width: 32,
      height: 32,
      hotX: 4,
      hotY: 2,
      pngBase64: 'iVBORw0KGgo=',
    }),
    true,
  );
  const encodedCursor = encodeRemoteControlCursorSync(cursorPacket, 42);
  assert.ok(encodedCursor instanceof Uint8Array);
  assert.equal(isRemoteControlBinaryFrame(encodedCursor), true);
  assert.equal(decodeRemoteControlBinaryInput(encodedCursor), null);
  const decodedCursor = decodeRemoteControlCursorSync(encodedCursor);
  assert.ok(decodedCursor);
  assert.equal(decodedCursor.seq, 42);
  assert.equal(decodedCursor.packet.type, 'cursorSync');
  assert.equal(decodedCursor.packet.actorPeerId, 'peer-a');
  assert.equal(decodedCursor.packet.cursorShape, 'pointer');
  assert.equal(decodedCursor.packet.imageId, '0123456789abcdef');
  assert.equal(decodedCursor.packet.mouseLocked, true);
  assert.equal(decodedCursor.packet.embeddedInVideo, false);
  assert.equal(decodedCursor.packet.elevationBlocked, false);
});

test('gamepad binary codec, W3C snapshot conversion, and elevation flag roundtrip cleanly', () => {
  const stateEvent: RemoteInputEvent = {
    kind: 'gamepadState',
    padIndex: 2,
    buttons: 0x9001,
    leftTrigger: 128,
    rightTrigger: 255,
    thumbLx: -32768,
    thumbLy: 32767,
    thumbRx: 1234,
    thumbRy: -4321,
  };
  const encodedState = encodeRemoteControlBinaryInput('screen-1', stateEvent, 77);
  assert.ok(encodedState instanceof Uint8Array);
  const decodedState = decodeRemoteControlBinaryInput(encodedState);
  assert.ok(decodedState);
  assert.equal(decodedState.mediaId, 'screen-1');
  assert.equal(decodedState.seq, 77);
  assert.deepEqual(decodedState.event, stateEvent);

  const disconnectEvent: RemoteInputEvent = { kind: 'gamepadDisconnect', padIndex: 2 };
  const encodedDisconnect = encodeRemoteControlBinaryInput('screen-1', disconnectEvent, 78);
  assert.ok(encodedDisconnect instanceof Uint8Array);
  const decodedDisconnect = decodeRemoteControlBinaryInput(encodedDisconnect);
  assert.ok(decodedDisconnect);
  assert.deepEqual(decodedDisconnect.event, disconnectEvent);

  // Idle drift below deadzone should not lazily attach a virtual controller; real press should
  const idleButtons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  assert.equal(
    hasMeaningfulGamepadInput({
      index: 0,
      buttons: idleButtons,
      axes: [0.09, -0.1, 0.02, 0.05],
    }),
    false,
  );
  const pressedButtons = idleButtons.map((b, i) => (i === 0 ? { pressed: true, value: 1 } : b));
  assert.equal(
    hasMeaningfulGamepadInput({
      index: 0,
      buttons: pressedButtons,
      axes: [0, -1, 0.5, 1],
    }),
    true,
  );

  // W3C Y axes (-1 = up, +1 = down) invert to XInput (+32767 = up, -32768 = down)
  const snapshot = readGamepadSnapshotState({
    index: 0,
    buttons: pressedButtons.map((b, i) => (i === 7 ? { pressed: true, value: 1 } : b)),
    axes: [0, -1, 0.5, 1],
  });
  assert.equal(snapshot.buttons & 0x1000, 0x1000); // A
  assert.equal(snapshot.rightTrigger, 255);
  assert.equal(snapshot.thumbLx, 0);
  assert.equal(snapshot.thumbLy, 32767);
  assert.equal(snapshot.thumbRx, Math.round(0.5 * 32767));
  assert.equal(snapshot.thumbRy, -32768);

  const elevatedCursor: Extract<RemoteControlHostPacket, { type: 'cursorSync' }> = {
    type: 'cursorSync',
    mediaId: 'screen-1',
    active: true,
    visible: false,
    x: 0.5,
    y: 0.5,
    cursorShape: 'default',
    mouseLocked: false,
    hostBusy: false,
    elevationBlocked: true,
    actorPeerId: 'peer-a',
    embeddedInVideo: false,
  };
  const encodedCursor = encodeRemoteControlCursorSync(elevatedCursor, 9);
  assert.ok(encodedCursor instanceof Uint8Array);
  const decodedCursor = decodeRemoteControlCursorSync(encodedCursor);
  assert.ok(decodedCursor);
  assert.equal(decodedCursor.packet.elevationBlocked, true);
});

test('RemoteControlHostManager enforces gamepadEnabled, syncs native peer permissions, and propagates elevationBlocked', async () => {
  const sent: Array<{ peerId: string; packet: RemoteControlHostPacket }> = [];
  const applied: RemoteInputEvent[] = [];
  const released: Array<string | undefined> = [];
  const disconnectedPads: string[] = [];
  const nativeSyncs: Array<{ peerId: string; authorized: boolean; gamepadEnabled: boolean }> = [];

  const manager = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: (mediaId) => (mediaId === 'screen-1' ? { sessionId: 'sess-1', cursorCaptured: true } : null),
    sendToPeer: (peerId, packet) => sent.push({ peerId, packet }),
    setMonitorActive: () => {},
    applyInput: async (_controllerId, _sessionId, event) => {
      applied.push(event);
      return { accepted: true, hostBusy: false };
    },
    releaseInputs: (controllerId) => released.push(controllerId),
    syncNativePeer: (peerId, _mediaId, _sessionId, authorized, _mouse, _kbd, gamepadEnabled) => {
      nativeSyncs.push({ peerId, authorized, gamepadEnabled });
    },
    disconnectControllerGamepads: (controllerId) => disconnectedPads.push(controllerId),
    onChange: () => {},
  });

  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-a');
  manager.answerRequest('peer-a:screen-1', true);
  assert.equal(nativeSyncs.at(-1)?.authorized, true);
  assert.equal(nativeSyncs.at(-1)?.gamepadEnabled, true);

  manager.setHostPriorityState(true, 'default', true);
  assert.equal(manager.isElevationBlocked(), true);
  const latestState = sent.filter((entry) => entry.packet.type === 'state').at(-1);
  assert.ok(latestState && latestState.packet.type === 'state');
  assert.equal(latestState.packet.elevationBlocked, true);
  assert.equal(latestState.packet.gamepadEnabled, true);

  manager.receiveClientPacket(
    {
      type: 'input',
      mediaId: 'screen-1',
      event: {
        kind: 'gamepadState',
        padIndex: 0,
        buttons: 0x1000,
        leftTrigger: 0,
        rightTrigger: 0,
        thumbLx: 0,
        thumbLy: 0,
        thumbRx: 0,
        thumbRy: 0,
      },
    },
    'peer-a',
  );
  await Promise.resolve();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].kind, 'gamepadState');

  // Disabling gamepad permission blocks subsequent gamepadState, syncs native peer, and unplugs pads
  manager.setControllerPermissions('peer-a', 'screen-1', { gamepadEnabled: false });
  assert.equal(disconnectedPads.includes('peer-a:screen-1'), true);
  assert.equal(nativeSyncs.at(-1)?.gamepadEnabled, false);
  manager.receiveClientPacket(
    {
      type: 'input',
      mediaId: 'screen-1',
      event: {
        kind: 'gamepadState',
        padIndex: 0,
        buttons: 0x2000,
        leftTrigger: 0,
        rightTrigger: 0,
        thumbLx: 0,
        thumbLy: 0,
        thumbRx: 0,
        thumbRy: 0,
      },
    },
    'peer-a',
  );
  await Promise.resolve();
  assert.equal(applied.length, 1);

  manager.receiveClientPacket({ type: 'release', mediaId: 'screen-1' }, 'peer-a');
  assert.equal(manager.getControllers().length, 0);
  assert.equal(nativeSyncs.at(-1)?.authorized, false);
  assert.equal(released.includes('peer-a:screen-1'), true);

  // Configured default permissions apply to newly accepted controllers
  let defaults = { mouseEnabled: false, keyboardEnabled: true, gamepadEnabled: false };
  const managerWithDefaults = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: (mediaId) => (mediaId === 'screen-1' ? { sessionId: 'sess-1', cursorCaptured: true } : null),
    sendToPeer: () => {},
    setMonitorActive: () => {},
    applyInput: async () => ({ accepted: true, hostBusy: false }),
    releaseInputs: () => {},
    getDefaultPermissions: () => defaults,
    onChange: () => {},
  });
  managerWithDefaults.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-z');
  managerWithDefaults.answerRequest('peer-z:screen-1', true);
  assert.deepEqual(
    managerWithDefaults.getControllers().map((c) => ({
      mouseEnabled: c.mouseEnabled,
      keyboardEnabled: c.keyboardEnabled,
      gamepadEnabled: c.gamepadEnabled,
    })),
    [defaults],
  );

  // Explicit per-request permission overrides selected in the consent toast take precedence
  managerWithDefaults.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-override');
  managerWithDefaults.answerRequest('peer-override:screen-1', true, {
    mouseEnabled: false,
    keyboardEnabled: true,
    gamepadEnabled: true,
  });
  const overridden = managerWithDefaults.getControllers().find((c) => c.peerId === 'peer-override');
  assert.ok(overridden);
  assert.equal(overridden.mouseEnabled, false);
  assert.equal(overridden.keyboardEnabled, true);
  assert.equal(overridden.gamepadEnabled, true);

  assert.equal(validRemoteControlHostPacket({ type: 'gamepadRemoved', mediaId: 'screen-1', padIndex: 1 }), true);
  assert.equal(validRemoteControlHostPacket({ type: 'gamepadRemoved', mediaId: 'screen-1', padIndex: 16 }), false);
});

test('custom input bindings remap keys, shortcuts, non-standard gamepad axes, and toast actions', () => {
  const rules = [
    { id: '1', fromCode: 'CapsLock', toCode: 'ControlLeft' },
    { id: '2', fromCode: 'KeyA', toCode: 'KeyB' },
    { id: '3', fromCode: 'KeyB', toCode: 'KeyA' },
  ];
  assert.deepEqual(resolveKeyRemapping(rules, 'CapsLock', 'CapsLock', 20), {
    code: 'ControlLeft',
    key: 'Control',
    vk: undefined,
    remapped: true,
  });
  // Swapped keys map in a single pass without chaining back to KeyA
  assert.equal(resolveKeyRemapping(rules, 'KeyA', 'a').code, 'KeyB');
  assert.equal(resolveKeyRemapping(rules, 'KeyB', 'b').code, 'KeyA');

  assert.equal(
    matchesShortcut(
      { code: 'KeyM', ctrlKey: true, shiftKey: true, altKey: false },
      { code: 'KeyM', ctrlKey: true, shiftKey: true, altKey: false },
    ),
    true,
  );
  assert.equal(
    matchesShortcut(
      { code: 'KeyM', ctrlKey: false, shiftKey: true, altKey: false },
      { code: 'KeyM', ctrlKey: true, shiftKey: true, altKey: false },
    ),
    false,
  );

  // Remap non-standard controller: right stick vertical on axis[5], trigger on axis[4] (-1..+1), swapped R2/Start
  const profile = createDefaultGamepadProfile('custom-pad', 'Custom Pad');
  profile.deadzone = 0.1;
  profile.bindings.ryPos = { kind: 'axis', index: 5, dir: -1, rest: 0 };
  profile.bindings.ryNeg = { kind: 'axis', index: 5, dir: 1, rest: 0 };
  profile.bindings.leftTrigger = { kind: 'axis', index: 4, dir: 1, rest: -1 };
  profile.bindings.rightTrigger = { kind: 'button', index: 9 };
  profile.bindings.start = { kind: 'button', index: 7 };

  const customPad = {
    index: 0,
    id: 'custom-pad',
    buttons: Array.from({ length: 17 }, (_, idx) =>
      idx === 9 || idx === 7 ? { pressed: true, value: 1 } : { pressed: false, value: 0 },
    ),
    // axes[3] is dead/unwired; vertical input arrives on axes[5]; trigger on axis[4] is at halfway (0)
    axes: [0, 0, 0.5, 0, 0, -1],
  };

  assert.equal(hasMeaningfulGamepadInput(customPad, profile), true);
  const mapped = readGamepadSnapshotState(customPad, profile);
  assert.equal(mapped.thumbRy, 32767);
  assert.equal(mapped.rightTrigger, 255);
  assert.equal(mapped.leftTrigger, 128);
  assert.equal(mapped.buttons & 0x0010, 0x0010); // Start bound to button 7

  // Capture ignores resting -1 axis and detects axis[5] movement
  const captured = detectGamepadCapture(Array(17).fill(0), [0, 0, 0, 0, -1, 0], {
    index: 0,
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
    axes: [0, 0, 0, 0, -1, -0.85],
  });
  assert.deepEqual(captured, { kind: 'axis', index: 5, dir: -1, rest: 0 });

  const capturedRestNegOne = detectGamepadCapture(Array(17).fill(0), [0, 0, 0, 0, -1, 0], {
    index: 0,
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
    axes: [0, 0, 0, 0, 0.9, 0],
  });
  assert.deepEqual(capturedRestNegOne, { kind: 'axis', index: 4, dir: 1, rest: -1 });

  // Deduplicated action toast preserves single instance and action callback
  const tm = new ToastManager();
  let triggered = 0;
  tm.show('Driver missing', 5000, 'warning', {
    dedupeKey: 'vigem',
    action: {
      label: 'Install',
      onAction: () => {
        triggered++;
      },
    },
  });
  tm.show('Driver still missing', 5000, 'warning', {
    dedupeKey: 'vigem',
    action: {
      label: 'Install',
      onAction: () => {
        triggered++;
      },
    },
  });
  let list: Array<{ id: string; message: string; action?: { onAction: () => void | Promise<void> } }> = [];
  const unsub = tm.subscribe((items) => {
    list = items;
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].message, 'Driver still missing');
  void list[0].action?.onAction();
  assert.equal(triggered, 1);
  tm.remove(list[0].id);
  unsub();
});

test('RemoteControlActivityTracker records accepted per-device and per-gamepad blinks and ignores blocked inputs', () => {
  const tracker = new RemoteControlActivityTracker();
  const manager = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: (mediaId) => (mediaId === 'screen-1' ? { sessionId: 'sess-1', cursorCaptured: true } : null),
    sendToPeer: () => {},
    setMonitorActive: () => {},
    applyInput: async () => ({ accepted: true, hostBusy: false }),
    releaseInputs: () => {},
    onInputActivity: (peerId, mediaId, event) => tracker.recordEvent(peerId, mediaId, event, 1000),
    onActivityCleared: ({ controllerKey, peerId, mediaId }) => {
      if (controllerKey) tracker.clearController(controllerKey);
      else if (peerId) tracker.clearPeer(peerId);
      else if (mediaId) tracker.clearMedia(mediaId);
      else tracker.clear();
    },
    onChange: () => {},
  });

  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-a');
  manager.answerRequest('peer-a:screen-1', true, {
    mouseEnabled: false,
    keyboardEnabled: true,
    gamepadEnabled: true,
  });

  // Blocked mouse input does not trigger mouse flash
  manager.receiveClientPacket(
    { type: 'input', mediaId: 'screen-1', event: { kind: 'mouseMove', x: 0.5, y: 0.5 } },
    'peer-a',
  );
  assert.equal(tracker.getControllerActivity('peer-a:screen-1', 1050).mouseActive, false);

  // Keyboard and non-neutral gamepad inputs light up controller and specific virtual gamepad slot
  manager.receiveClientPacket(
    { type: 'input', mediaId: 'screen-1', event: { kind: 'key', code: 'KeyW', key: 'w', down: true } },
    'peer-a',
  );
  manager.receiveClientPacket(
    {
      type: 'input',
      mediaId: 'screen-1',
      event: {
        kind: 'gamepadState',
        padIndex: 1,
        buttons: 0x1000,
        leftTrigger: 0,
        rightTrigger: 0,
        thumbLx: 0,
        thumbLy: 0,
        thumbRx: 0,
        thumbRy: 0,
      },
    },
    'peer-a',
  );

  const act = tracker.getControllerActivity('peer-a:screen-1', 1100);
  assert.equal(act.keyboardActive, true);
  assert.equal(act.keyboardSeq, 1);
  assert.equal(act.gamepadActive, true);
  assert.equal(act.gamepadSeq, 1);
  assert.equal(tracker.getGamepadActivity('peer-a:screen-1:1', 1100).active, true);
  assert.equal(tracker.getGamepadActivity('peer-a:screen-1:0', 1100).active, false);

  // Activity decays cleanly after hold window and clears immediately on revoke
  assert.equal(tracker.getControllerActivity('peer-a:screen-1', 2000).keyboardActive, false);
  manager.revokeController('peer-a', 'screen-1');
  assert.equal(tracker.getGamepadActivity('peer-a:screen-1:1', 1100).active, false);
});

test('Chromium POV HAT switch axes[9] captures and decodes individual D-Pad directions without misfiring at rest', () => {
  const restAxes = [0, 0, 0, 0, 0, 0, 0, 0, 0, 1.2857];
  const emptyBtns: number[] = Array(12).fill(0);
  const makePad = (hatVal: number) => ({
    buttons: emptyBtns.map(() => ({ pressed: false, value: 0 })),
    axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, hatVal],
  });

  // Resting at > 1.08 must never capture any HAT or axis binding
  assert.equal(detectGamepadCapture(emptyBtns, restAxes, makePad(1.2857), 'dpadUp'), null);

  const capUp = detectGamepadCapture(emptyBtns, restAxes, makePad(-1.0), 'dpadUp');
  const capRight = detectGamepadCapture(emptyBtns, restAxes, makePad(-0.4286), 'dpadRight');
  const capDown = detectGamepadCapture(emptyBtns, restAxes, makePad(0.1429), 'dpadDown');
  const capLeft = detectGamepadCapture(emptyBtns, restAxes, makePad(0.7143), 'dpadLeft');

  assert.deepEqual(capUp, { kind: 'hat', index: 9, dir: 'up' });
  assert.deepEqual(capRight, { kind: 'hat', index: 9, dir: 'right' });
  assert.deepEqual(capDown, { kind: 'hat', index: 9, dir: 'down' });
  assert.deepEqual(capLeft, { kind: 'hat', index: 9, dir: 'left' });

  const profile = createDefaultGamepadProfile('hat-pad', 'HAT Pad');
  profile.bindings.dpadUp = capUp;
  profile.bindings.dpadRight = capRight;
  profile.bindings.dpadDown = capDown;
  profile.bindings.dpadLeft = capLeft;

  // Released HAT (+1.2857) must activate zero D-Pad bits
  assert.equal(readGamepadSnapshotState(makePad(1.2857), profile).buttons & 0x000f, 0);
  assert.equal(readGamepadSnapshotState(makePad(-1.0), profile).buttons & 0x000f, 0x0001);
  assert.equal(readGamepadSnapshotState(makePad(0.1429), profile).buttons & 0x000f, 0x0002);
  assert.equal(readGamepadSnapshotState(makePad(0.7143), profile).buttons & 0x000f, 0x0004);
  assert.equal(readGamepadSnapshotState(makePad(-0.4286), profile).buttons & 0x000f, 0x0008);
  // Diagonal Down+Left (sector 5 -> ~0.4286) activates both Down and Left
  assert.equal(readGamepadSnapshotState(makePad(0.4286), profile).buttons & 0x000f, 0x0002 | 0x0004);
});

test('Remote control administrator elevation requires explicit host consent and UAC readiness', async () => {
  assert.equal(validRemoteControlClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }), true);
  assert.equal(validRemoteControlClientPacket({ type: 'cancelElevation', mediaId: 'screen-1' }), true);
  assert.equal(
    validRemoteControlHostPacket({ type: 'elevationDecline', mediaId: 'screen-1', reason: 'declined' }),
    true,
  );
  assert.equal(
    validRemoteControlHostPacket({
      type: 'state',
      mediaId: 'screen-1',
      mouseEnabled: true,
      keyboardEnabled: true,
      gamepadEnabled: true,
      adminEnabled: true,
      cursorCaptured: true,
      hostBusy: false,
      elevationBlocked: false,
      cursorShape: 'default',
    }),
    true,
  );

  const sent: Array<{ peerId: string; packet: RemoteControlHostPacket }> = [];
  const nativeElevationCalls: Array<{ peerId: string; mediaId: string; enabled: boolean }> = [];
  let uacConsentResult = false;
  let uacChecks = 0;

  const manager = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: (mediaId) => (mediaId === 'screen-1' ? { sessionId: 'sess-1', cursorCaptured: true } : null),
    sendToPeer: (peerId, packet) => sent.push({ peerId, packet }),
    setMonitorActive: () => {},
    applyInput: async () => ({ accepted: false, hostBusy: false, elevationBlocked: true }),
    releaseInputs: () => {},
    ensureElevationReady: async () => {
      uacChecks += 1;
      return uacConsentResult;
    },
    setNativeControllerElevation: (peerId, mediaId, enabled) => {
      nativeElevationCalls.push({ peerId, mediaId, enabled });
    },
    onChange: () => {},
  });

  // Normal accept never grants admin permission automatically
  manager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-a');
  manager.answerRequest('peer-a:screen-1', true);
  assert.equal(manager.getControllers()[0]?.adminEnabled, false);
  const acceptPkt = sent.find((item) => item.packet.type === 'accept')?.packet;
  assert.equal(acceptPkt?.type === 'accept' && acceptPkt.adminEnabled, false);

  // Blocked input marks elevationBlocked
  manager.receiveClientPacket(
    { type: 'input', mediaId: 'screen-1', event: { kind: 'mouseMove', x: 0.5, y: 0.5 } },
    'peer-a',
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(manager.isElevationBlocked(), true);

  // Viewer can request and cancel admin request while keeping session active
  manager.receiveClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }, 'peer-a');
  assert.equal(manager.getElevationRequests().length, 1);
  manager.receiveClientPacket({ type: 'cancelElevation', mediaId: 'screen-1' }, 'peer-a');
  assert.equal(manager.getElevationRequests().length, 0);
  assert.equal(manager.getControllers().length, 1);

  // Host decline clears pending request and notifies viewer without revoking session
  manager.receiveClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }, 'peer-a');
  const declinedOk = await manager.answerElevationRequest('peer-a:screen-1', false);
  assert.equal(declinedOk, false);
  assert.equal(manager.getControllers()[0]?.adminEnabled, false);
  assert.equal(
    sent.some((item) => item.packet.type === 'elevationDecline'),
    true,
  );

  // Host approves but UAC prompt is cancelled -> still no admin access, emits elevationDecline
  sent.length = 0;
  uacConsentResult = false;
  manager.receiveClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }, 'peer-a');
  const canceledUacOk = await manager.answerElevationRequest('peer-a:screen-1', true);
  assert.equal(canceledUacOk, false);
  assert.equal(uacChecks, 1);
  assert.equal(manager.getControllers()[0]?.adminEnabled, false);
  assert.equal(
    sent.some((item) => item.packet.type === 'elevationDecline'),
    true,
  );

  // Host approves and UAC succeeds -> adminEnabled granted and native elevation synced
  sent.length = 0;
  uacConsentResult = true;
  manager.receiveClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }, 'peer-a');
  const grantedOk = await manager.answerElevationRequest('peer-a:screen-1', true);
  assert.equal(grantedOk, true);
  assert.equal(uacChecks, 2);
  assert.equal(manager.getControllers()[0]?.adminEnabled, true);
  assert.equal(manager.isElevationBlocked(), false);
  assert.deepEqual(nativeElevationCalls.at(-1), {
    peerId: 'peer-a',
    mediaId: 'screen-1',
    enabled: true,
  });
  const grantedState = sent.find((item) => item.packet.type === 'state')?.packet;
  assert.equal(grantedState?.type === 'state' && grantedState.adminEnabled, true);
  assert.equal(grantedState?.type === 'state' && grantedState.elevationBlocked, false);

  // Revoking controller resets native elevation
  manager.revokeController('peer-a', 'screen-1');
  assert.deepEqual(nativeElevationCalls.at(-1), {
    peerId: 'peer-a',
    mediaId: 'screen-1',
    enabled: false,
  });

  // Failing native controller registration refuses to falsely enable adminEnabled
  const failingManager = new RemoteControlHostManager({
    isHostSupported: () => true,
    getScreenStream: () => ({ sessionId: 'sess-1', cursorCaptured: true }),
    sendToPeer: (peerId, packet) => sent.push({ peerId, packet }),
    setMonitorActive: () => {},
    applyInput: async () => ({ accepted: false, hostBusy: false, elevationBlocked: true }),
    releaseInputs: () => {},
    ensureElevationReady: async () => true,
    setNativeControllerElevation: async (_peerId, _mediaId, enabled) => {
      if (enabled) throw new Error('missing controllerId');
    },
    onChange: () => {},
  });
  sent.length = 0;
  failingManager.receiveClientPacket({ type: 'request', mediaId: 'screen-1' }, 'peer-b');
  failingManager.answerRequest('peer-b:screen-1', true);
  failingManager.receiveClientPacket({ type: 'requestElevation', mediaId: 'screen-1' }, 'peer-b');
  const nativeFailOk = await failingManager.answerElevationRequest('peer-b:screen-1', true);
  assert.equal(nativeFailOk, false);
  assert.equal(failingManager.getControllers()[0]?.adminEnabled, false);
  assert.equal(
    sent.some((item) => item.packet.type === 'elevationDecline'),
    true,
  );
});

test('Raw PlayStation adapter layouts map shoulders, triggers and face buttons to the right Xbox controls', () => {
  const makeRawPad = (id: string, mapping: string, pressed: number[], axes: number[] = []) => ({
    index: 0,
    id,
    mapping,
    buttons: Array.from({ length: 12 }, (_, i) => ({
      pressed: pressed.includes(i),
      value: pressed.includes(i) ? 1 : 0,
    })),
    axes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1.2857].map((v, i) => axes[i] ?? v),
  });
  const ps2Id = 'Twin USB Joystick (Vendor: 0810 Product: 0001)';
  const config = createDefaultInputBindings();
  const readRaw = (pressed: number[], axes?: number[], id = ps2Id, mapping = '') => {
    const pad = makeRawPad(id, mapping, pressed, axes);
    return readGamepadSnapshotState(pad, resolveGamepadProfile(config, pad));
  };

  // Raw order: 0 Triangle, 1 Circle, 2 Cross, 3 Square, 4 L2, 5 R2, 6 L1, 7 R1.
  assert.equal(readRaw([2]).buttons, 0x1000, 'Cross -> A');
  assert.equal(readRaw([1]).buttons, 0x2000, 'Circle -> B');
  assert.equal(readRaw([3]).buttons, 0x4000, 'Square -> X');
  assert.equal(readRaw([0]).buttons, 0x8000, 'Triangle -> Y');
  assert.equal(readRaw([6]).buttons, 0x0100, 'L1 -> LB');
  assert.equal(readRaw([7]).buttons, 0x0200, 'R1 -> RB');
  const triggers = readRaw([4, 5]);
  assert.equal(triggers.buttons, 0);
  assert.equal(triggers.leftTrigger, 255);
  assert.equal(triggers.rightTrigger, 255);
  assert.equal(readRaw([], [0, 0, 0, 0, 0, 0, 0, 0, 0, -1]).buttons, 0x0001, 'HAT up -> D-pad up');
  assert.equal(readRaw([], [0, 0, 0, 0, 0, 1]).thumbRx, 32767, 'Rz -> right stick X');

  // Pads WebView2 already remaps keep the standard layout.
  assert.equal(readRaw([4], undefined, ps2Id, 'standard').buttons, 0x0100);
  assert.equal(readRaw([2], undefined, 'Xbox 360 Controller (XInput STANDARD GAMEPAD)').buttons, 0x4000);

  // Deliberate overrides in the shared profile survive the layout translation.
  config.gamepadProfiles[GAMEPAD_DEFAULT_PROFILE_ID].bindings.a = { kind: 'button', index: 9 };
  assert.equal(readRaw([9]).buttons & 0x1000, 0x1000);
  assert.equal(readRaw([3]).buttons, 0x4000);
});

test('Stick deadzone is radial so near-cardinal pushes keep their minor axis', () => {
  const profile = createDefaultGamepadProfile('radial-pad', 'Radial Pad');
  profile.deadzone = 0.3;
  const readLeft = (x: number, y: number) =>
    readGamepadSnapshotState({ index: 0, buttons: [], axes: [x, y, 0, 0] }, profile);

  // Mostly up with a slight right offset: an axial deadzone would zero X and snap to straight up.
  const nearUp = readLeft(0.2, -0.95);
  assert.ok(nearUp.thumbLx > 0, 'minor axis survives');
  assert.ok(Math.abs(nearUp.thumbLx / nearUp.thumbLy - 0.2 / 0.95) < 0.01, 'direction is preserved');

  // Inside the circle is dead; full cardinal and square-gate diagonal still reach the edge.
  assert.deepEqual([readLeft(0.2, 0.2).thumbLx, readLeft(0.2, 0.2).thumbLy], [0, 0]);
  assert.equal(readLeft(1, 0).thumbLx, 32767);
  assert.equal(readLeft(1, -1).thumbLx, 32767);
  assert.equal(readLeft(1, -1).thumbLy, 32767);
});
