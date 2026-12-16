import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestDOM, type DOMEnvironment } from '../helpers/browser_mocks.ts';
import { RoomService } from '../../src/services/room_service.ts';
import { voiceManager } from '../../src/audio/voice_manager.ts';

type VoiceInternals = { notify(): void; inputLevelDb: number; effectiveThresholdDb: number; micMuted: boolean };

describe('Room service voice notifications', () => {
  let domEnv: DOMEnvironment | null = null;

  beforeEach(() => {
    domEnv = setupTestDOM();
  });

  afterEach(() => {
    domEnv?.cleanup();
    domEnv = null;
  });

  it('does not re-render room consumers for input meter updates', () => {
    const roomService = RoomService.getInstance();
    const voice = voiceManager as unknown as VoiceInternals;
    let notifications = 0;
    const unsubscribe = roomService.subscribe(() => notifications++);
    try {
      for (let level = -60; level < -40; level++) {
        voice.inputLevelDb = level;
        voice.effectiveThresholdDb = level - 5;
        voice.notify();
      }
      assert.equal(notifications, 0);
      assert.equal(roomService.voice.voiceInputLevelDb, -41, 'the meter value is still mirrored');

      voice.micMuted = !voice.micMuted;
      voice.notify();
      assert.equal(notifications, 1, 'a visible voice change still notifies');
      voice.micMuted = !voice.micMuted;
      voice.notify();
    } finally {
      unsubscribe();
    }
  });
  it('keeps the microphone muted outside a room, on join and when changing rooms', () => {
    const { voice } = RoomService.getInstance();
    assert.equal(voice.voiceMicMuted, true);
    voiceManager.enterRoomMuted();
    voiceManager.toggleMicMute();
    assert.equal(voice.voiceMicMuted, false);
    voice.muteForRoomChange();
    assert.equal(voice.voiceMicMuted, true);
    voiceManager.toggleMicMute();
    voice.leaveVoice();
    assert.equal(voice.voiceMicMuted, true);
  });
});
