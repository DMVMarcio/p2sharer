import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { PeerInfo } from '../core/types.ts';
import type { UserVoiceVolumePreference, VoicePeerState, VoicePreferences } from '../core/media/voice_preferences.ts';
import { voiceManager } from '../audio/voice_manager.ts';
import { logDiagnostic } from '../core/logger.ts';
import { t } from '../i18n/index.ts';
import { showToast } from '../hooks/useToast.ts';
import { soundEffects } from '../ui/sound_effects.ts';

/** A peer's announced voice state. */
type RemoteVoiceState = { inVoice: boolean; muted: boolean; deafened: boolean };

/** What voice controls need from the room service. */
export interface RoomVoiceControlsHost {
  readonly roomManager: GroupRoomManager | null;
  readonly peers: PeerInfo[];
  /** Tells room consumers that voice state changed. */
  notify(): void;
}

function sameVoicePeers(a: Record<string, VoicePeerState>, b: Record<string, VoicePeerState>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((peerId) => {
    const left = a[peerId];
    const right = b[peerId];
    return (
      right !== undefined &&
      left.inVoice === right.inVoice &&
      left.muted === right.muted &&
      left.deafened === right.deafened &&
      left.speaking === right.speaking
    );
  });
}

/**
 * Room voice as the interface sees it: a snapshot of the voice manager plus each peer's
 * announced state, and the join, mute, deafen, preference, mic test and volume actions.
 */
export class RoomVoiceControls {
  public inVoice = false;
  public voiceMicMuted = true;
  public voiceDeafened = false;
  public isLocalSpeaking = false;
  public voiceInputLevelDb = -100;
  public voiceThresholdDb = -50;
  public voiceMicTestActive = false;
  public voiceTestGateOpen = false;
  public voicePreferences: VoicePreferences = voiceManager.getPreferences();
  public voicePeers: Record<string, VoicePeerState> = {};
  private remoteVoiceStates: Record<string, RemoteVoiceState> = {};
  private voiceJoinPromise: Promise<void> | null = null;
  private readonly host: RoomVoiceControlsHost;

  constructor(host: RoomVoiceControlsHost) {
    this.host = host;
    this.syncVoiceSnapshot();
    voiceManager.subscribe(() => {
      // The input meter updates about 20 times per second while in voice; only the meter
      // reads it (from voiceManager directly), so it must not re-render every room consumer.
      if (this.syncVoiceSnapshot()) this.host.notify();
    });
  }

  /** Copies the voice snapshot; returns whether anything besides the input meter changed. */
  public syncVoiceSnapshot(): boolean {
    const snap = voiceManager.getSnapshot();
    const previousPeers = this.voicePeers;
    const changed =
      this.inVoice !== snap.inVoice ||
      this.voiceMicMuted !== snap.micMuted ||
      this.voiceDeafened !== snap.deafened ||
      this.isLocalSpeaking !== snap.isLocalSpeaking ||
      this.voiceMicTestActive !== snap.micTestActive ||
      JSON.stringify(this.voicePreferences) !== JSON.stringify(snap.preferences);
    this.inVoice = snap.inVoice;
    this.voiceMicMuted = snap.micMuted;
    this.voiceDeafened = snap.deafened;
    this.isLocalSpeaking = snap.isLocalSpeaking;
    this.voiceInputLevelDb = snap.inputLevelDb;
    this.voiceThresholdDb = snap.effectiveThresholdDb;
    this.voiceMicTestActive = snap.micTestActive;
    this.voiceTestGateOpen = snap.isTestGateOpen;
    this.voicePreferences = snap.preferences;
    const nextPeers: Record<string, VoicePeerState> = {};
    for (const [peerId, state] of Object.entries(this.remoteVoiceStates)) {
      nextPeers[peerId] = {
        peerId,
        inVoice: state.inVoice,
        muted: state.muted,
        deafened: state.deafened,
        speaking: Boolean(state.inVoice && !state.muted && !state.deafened && snap.remoteSpeaking[peerId]),
      };
    }
    this.voicePeers = nextPeers;
    return changed || !sameVoicePeers(previousPeers, nextPeers);
  }

  public async joinVoice(): Promise<void> {
    if (voiceManager.inVoice) return;
    voiceManager.enterRoomMuted();
    this.host.roomManager?.setLocalVoiceState({ inVoice: true, muted: true, deafened: false }, null);
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public leaveVoice(_silent = false): void {
    this.voiceJoinPromise = null;
    this.host.roomManager?.setLocalVoiceState({ inVoice: false, muted: false, deafened: false }, null);
    voiceManager.leaveVoice();
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public toggleVoiceMute(): Promise<void> {
    if (!voiceManager.inVoice) return Promise.resolve();
    if (!voiceManager.micMuted) {
      const res = voiceManager.toggleMicMute();
      soundEffects.playVoiceMute();
      this.host.roomManager?.setLocalVoiceState({
        inVoice: true,
        muted: res.micMuted,
        deafened: res.deafened,
      });
      this.syncVoiceSnapshot();
      this.host.notify();
      return Promise.resolve();
    }

    if (this.voiceJoinPromise) return this.voiceJoinPromise;
    const manager = this.host.roomManager;
    const task = (async () => {
      try {
        const res = await voiceManager.activateMicAndUnmute();
        if (this.host.roomManager !== manager) {
          // The room changed while the microphone was opening: the new room starts muted.
          if (this.host.roomManager) voiceManager.enterRoomMuted();
          else voiceManager.leaveVoice();
          return;
        }
        if (res.autoUndeafened) {
          soundEffects.playVoiceUndeafen();
        } else {
          soundEffects.playVoiceUnmute();
        }
        manager?.setLocalVoiceState({ inVoice: true, muted: res.micMuted, deafened: res.deafened }, res.stream);
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        const msg =
          name === 'NotAllowedError' || name === 'PermissionDeniedError'
            ? t('voice.micPermissionError')
            : t('voice.micUnavailableError');
        showToast(msg, 4500, 'error');
        logDiagnostic('ERROR', 'voice.mic', 'Failed to activate microphone on unmute', {
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.voiceJoinPromise = null;
        this.syncVoiceSnapshot();
        this.host.notify();
      }
    })();
    this.voiceJoinPromise = task;
    return task;
  }

  public toggleVoiceDeafen(): void {
    if (!voiceManager.inVoice) return;
    const res = voiceManager.toggleDeafen();
    if (res.deafened) {
      soundEffects.playVoiceDeafen();
    } else {
      soundEffects.playVoiceUndeafen();
    }
    this.host.roomManager?.setLocalVoiceState({
      inVoice: true,
      muted: res.micMuted,
      deafened: res.deafened,
    });
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public async applyVoicePreferences(prefs: VoicePreferences, persist = true): Promise<void> {
    await voiceManager.applyPreferences(prefs, persist);
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public async startVoiceMicTest(): Promise<void> {
    try {
      await voiceManager.startMicTest();
    } catch (err) {
      voiceManager.stopMicTest();
      const name = err instanceof DOMException ? err.name : '';
      const msg =
        name === 'NotAllowedError' || name === 'PermissionDeniedError'
          ? t('voice.micPermissionError')
          : t('voice.micUnavailableError');
      showToast(msg, 4500, 'error');
      logDiagnostic('ERROR', 'voice.mic', 'Failed to start microphone test', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.syncVoiceSnapshot();
      this.host.notify();
    }
  }

  public stopVoiceMicTest(): void {
    voiceManager.stopMicTest();
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public setPeerVoiceVolume(
    peerId: string,
    volume: number,
    muted: boolean,
    publicKey?: string,
    username?: string,
  ): UserVoiceVolumePreference {
    const peer = this.host.peers.find((p) => p.id === peerId);
    const saved = voiceManager.setRemotePeerVolume(
      peerId,
      volume,
      muted,
      publicKey ?? peer?.publicKey,
      username ?? peer?.username,
    );
    this.syncVoiceSnapshot();
    this.host.notify();
    return saved;
  }

  public getPeerVoiceVolume(peerId: string, publicKey?: string, username?: string): UserVoiceVolumePreference {
    const peer = this.host.peers.find((p) => p.id === peerId);
    return voiceManager.getRemotePeerVolume(peerId, publicKey ?? peer?.publicKey, username ?? peer?.username);
  }

  /** Closes the microphone as soon as another room is being joined, before its connection is ready. */
  public muteForRoomChange(): void {
    if (!voiceManager.inVoice || voiceManager.micMuted) return;
    const { micMuted, deafened } = voiceManager.toggleMicMute();
    this.host.roomManager?.setLocalVoiceState({ inVoice: true, muted: micMuted, deafened });
    this.syncVoiceSnapshot();
  }

  /** Enters a newly joined room with the microphone muted. */
  public enterRoomMuted(manager: GroupRoomManager): void {
    voiceManager.enterRoomMuted();
    manager.setLocalVoiceState({ inVoice: true, muted: true, deafened: false }, null);
    this.syncVoiceSnapshot();
  }

  /** Keeps saved per-user volumes attached to peers whose identity became known. */
  public refreshPeerIdentities(peers: PeerInfo[]): void {
    for (const peer of peers) {
      if (peer.publicKey) {
        voiceManager.refreshRemotePeerIdentity(peer.id, peer.publicKey, peer.username);
      }
    }
  }

  public receiveStates(states: Record<string, RemoteVoiceState>): void {
    this.remoteVoiceStates = states;
    this.syncVoiceSnapshot();
    this.host.notify();
  }

  public receiveStream(peerId: string, stream: MediaStream | null): void {
    if (!stream || !voiceManager.inVoice) {
      voiceManager.detachRemoteVoice(peerId);
      return;
    }
    const peer = this.host.peers.find((p) => p.id === peerId);
    voiceManager.attachRemoteVoice(peerId, stream, peer?.publicKey, peer?.username);
  }

  public forgetPeer(peerId: string): void {
    voiceManager.detachRemoteVoice(peerId);
    if (this.remoteVoiceStates[peerId]) {
      const next = { ...this.remoteVoiceStates };
      delete next[peerId];
      this.remoteVoiceStates = next;
      this.syncVoiceSnapshot();
    }
  }

  /** Leaves voice and drops remote voice state when leaving the room. */
  public reset(): void {
    this.leaveVoice(true);
    this.remoteVoiceStates = {};
    this.voicePeers = {};
  }
}
