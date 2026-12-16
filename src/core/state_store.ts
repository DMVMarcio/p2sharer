import { DEFAULT_AUDIO_EXCLUSIONS, DEFAULT_AUDIO_SUB_EXCLUSIONS } from './media/audio_filter_presets.ts';
import { readNicknameStyle, type NicknameStyle } from './profile/nickname_style.ts';
import { normalizeBackground } from './appearance/background_color.ts';
import { streamDrawingLimit, STREAM_DRAWING_MAX } from './stream/stream_pointer.ts';
import type { ResolutionConfig, RoomSlotInfo, StreamFilterMode, ThemeMode, TurnConfig } from './types.ts';
import { parseTurnUrls } from '../p2p/ice_config.ts';
function isWebRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof process !== 'undefined' && process?.versions?.node) return false;
  const g = globalThis as unknown as { isTauri?: () => boolean | boolean };
  const isTauriGlobal = typeof g.isTauri === 'function' ? g.isTauri() : Boolean(g.isTauri);
  return !('__TAURI_INTERNALS__' in window || '__TAURI__' in window || isTauriGlobal);
}
import { detectHardwareAcceleration } from './media/hardware_acceleration.ts';
import { applyAppearanceAttributes } from './appearance/appearance_preferences.ts';

export interface TransmissionDefaults {
  resolution: string;
  fps: number;
  bitrate: number;
  quality: number;
  cursor: boolean;
}

export const INITIAL_TRANSMISSION_DEFAULTS = { resolution: '720p', fps: 30 } as const;

export class StateStore {
  private static instance: StateStore | null = null;

  public username: string = '';
  public nicknameStyle = readNicknameStyle();
  public peerNicknameStyles: Record<string, NicknameStyle> = {};
  public currentRoomCode: string = '';
  public currentRoomInvite: string = '';
  public currentRoomName: string = '';
  public currentRoomPassword: string = '';
  public isCreator: boolean = false;
  public isSharingScreen: boolean = false;
  public allowParticipantCursors = true;
  public allowParticipantPings = true;
  public allowParticipantDrawings = true;
  public participantDrawingLimit = STREAM_DRAWING_MAX;

  public layoutMode: 'grid' | 'spotlight' = 'grid';
  public pinnedPeerId: string | null = null;
  public subscribedStreams: Set<string> = new Set();
  public localPreviewStreams: Record<string, boolean> = {};
  public activePipPeers: Set<string> = new Set();
  public roomSlots: RoomSlotInfo[] = [];
  public editingStreamId: string | null = null;
  public streamOverlays: Record<string, string[]> = {};
  public dismissedAutoOverlays: Record<string, string[]> = {};
  public overlayPositions: Record<string, import('./media/media_streams').OverlayPosition> = {};
  public streamFilter: StreamFilterMode = 'all';

  public currentThemeMode: ThemeMode = 'dark';
  public currentAccentColor: string = 'cyan';
  public currentBackgroundColor: string = 'graphite';
  public animationsEnabled: boolean = true;
  public visualEffectsEnabled: boolean = true;
  public homeRoomPresencePolling: boolean =
    typeof localStorage === 'undefined' || localStorage.getItem('p2sharer_home_room_presence_polling') !== 'false';
  public turnFallbackEnabled: boolean =
    typeof localStorage === 'undefined' || localStorage.getItem('p2sharer_turn_fallback') !== 'false';

  public currentFps: number = INITIAL_TRANSMISSION_DEFAULTS.fps;
  public currentBitrate: number = this.getDefaultBitrateForResolution(INITIAL_TRANSMISSION_DEFAULTS.resolution);
  public currentQuality: number = 90;
  public rememberTransmissionSettings = true;
  public currentResolution: ResolutionConfig = this.parseResolution(INITIAL_TRANSMISSION_DEFAULTS.resolution);

  public isAudioFilterFullAudio: boolean = false;
  public selectedFilterMode: 'exclude' | 'include' = 'exclude';
  public excludeProcessNames: Set<string> = new Set(DEFAULT_AUDIO_EXCLUSIONS);
  public includeProcessNames: Set<string> = new Set();
  public excludePids: Set<number> = new Set();
  public includePids: Set<number> = new Set();
  public excludeSubProcessKeys: Set<string> = new Set(DEFAULT_AUDIO_SUB_EXCLUSIONS);
  public includeSubProcessKeys: Set<string> = new Set();

  /** Docked beside the stage, or floating over it (default). */
  public isChatDocked: boolean =
    typeof localStorage !== 'undefined' && localStorage.getItem('p2sharer_chat_docked') === 'true';
  public isSidebarCollapsed: boolean = true;
  public sidebarTab: 'chat' | 'participants' = 'chat';
  public unreadChatMessages = 0;
  /** Entering focus from the grid collapses the tray; opening it lasts until the grid returns. */
  public isSpotlightTrayCollapsed: boolean = true;

  public version: number = 0;
  private listeners: Set<() => void> = new Set();

  public static getInstance(): StateStore {
    if (!StateStore.instance) {
      StateStore.instance = new StateStore();
    }
    return StateStore.instance;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public notify(): void {
    this.version++;
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch (err) {
        console.error('Error in StateStore listener:', err);
      }
    });
  }

  public set(updater: (state: StateStore) => void): void {
    updater(this);
    this.notify();
  }

  /** Shows one card in focus, keeping it there when it is already the focused one. */
  public focusCard(id: string): void {
    if (this.layoutMode !== 'spotlight') this.isSpotlightTrayCollapsed = true;
    this.layoutMode = 'spotlight';
    this.pinnedPeerId = id;
  }

  public isPeerInPip(peerId: string): boolean {
    return this.activePipPeers.has(peerId);
  }

  public setPeerPipActive(peerId: string, active: boolean): void {
    if (active) {
      this.activePipPeers.add(peerId);
    } else {
      this.activePipPeers.delete(peerId);
    }
    this.notify();
  }

  constructor() {
    this.loadFromStorage();
  }

  public loadFromStorage(): void {
    if (typeof localStorage === 'undefined') return;
    this.allowParticipantCursors = localStorage.getItem('p2sharer_participant_cursors') !== 'false';
    this.participantDrawingLimit = streamDrawingLimit(
      Number(localStorage.getItem('p2sharer_drawing_limit') ?? STREAM_DRAWING_MAX),
    );
    this.allowParticipantDrawings = localStorage.getItem('p2sharer_participant_drawings') !== 'false';
    this.allowParticipantPings = localStorage.getItem('p2sharer_participant_pings') !== 'false';
    this.username = localStorage.getItem('p2sharer_username') || '';
    this.homeRoomPresencePolling = localStorage.getItem('p2sharer_home_room_presence_polling') !== 'false';
    this.turnFallbackEnabled = localStorage.getItem('p2sharer_turn_fallback') !== 'false';
    this.currentThemeMode = (localStorage.getItem('p2sharer_theme_mode') as ThemeMode) || 'dark';
    this.currentAccentColor = localStorage.getItem('p2sharer_accent_color') || 'cyan';
    this.currentBackgroundColor = normalizeBackground(localStorage.getItem('p2sharer_background_color') || 'graphite');

    const savedAnimations = localStorage.getItem('p2sharer_animations');
    const savedVisualEffects = localStorage.getItem('p2sharer_visual_effects');

    if (savedAnimations !== null) {
      this.animationsEnabled = savedAnimations !== 'false';
    } else {
      if (isWebRuntime() && !detectHardwareAcceleration()) {
        this.animationsEnabled = false;
        localStorage.setItem('p2sharer_animations', 'false');
      } else if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        this.animationsEnabled = false;
      } else {
        this.animationsEnabled = true;
      }
    }

    if (savedVisualEffects !== null) {
      this.visualEffectsEnabled = savedVisualEffects !== 'false';
    } else {
      if (isWebRuntime() && !detectHardwareAcceleration()) {
        this.visualEffectsEnabled = false;
        localStorage.setItem('p2sharer_visual_effects', 'false');
      } else {
        this.visualEffectsEnabled = true;
      }
    }

    applyAppearanceAttributes(this.animationsEnabled, this.visualEffectsEnabled);

    this.rememberTransmissionSettings = localStorage.getItem('p2sharer_remember_transmission_settings') !== 'false';
    const savedRes = localStorage.getItem('p2sharer_default_res') || INITIAL_TRANSMISSION_DEFAULTS.resolution;
    this.currentResolution = this.parseResolution(savedRes);
    this.currentFps = Number(localStorage.getItem('p2sharer_default_fps') || INITIAL_TRANSMISSION_DEFAULTS.fps);
    this.currentBitrate = parseInt(
      localStorage.getItem('p2sharer_default_bitrate') || String(this.getDefaultBitrateForResolution(savedRes)),
      10,
    );
    this.currentQuality = parseInt(localStorage.getItem('p2sharer_default_quality') || '90', 10);
    if (isNaN(this.currentQuality) || this.currentQuality < 50 || this.currentQuality > 100) {
      this.currentQuality = 90;
    }

    this.isAudioFilterFullAudio = localStorage.getItem('p2sharer_audio_filter_full') === 'true';
    this.selectedFilterMode =
      (localStorage.getItem('p2sharer_audio_filter_mode') as 'exclude' | 'include') || 'exclude';
    this.excludePids = new Set();
    this.includePids = new Set();
    const rawExclude = localStorage.getItem('p2sharer_audio_exclude_names');
    if (rawExclude !== null) {
      try {
        const savedExclude = JSON.parse(rawExclude);
        if (Array.isArray(savedExclude)) {
          this.excludeProcessNames = new Set(savedExclude.map((n: string) => n.toLowerCase()));
        } else {
          this.excludeProcessNames = new Set(DEFAULT_AUDIO_EXCLUSIONS);
        }
      } catch {
        this.excludeProcessNames = new Set(DEFAULT_AUDIO_EXCLUSIONS);
      }
    } else {
      this.excludeProcessNames = new Set(DEFAULT_AUDIO_EXCLUSIONS);
    }

    try {
      const savedInclude = JSON.parse(localStorage.getItem('p2sharer_audio_include_names') || '[]');
      if (Array.isArray(savedInclude)) {
        this.includeProcessNames = new Set(savedInclude.map((n: string) => n.toLowerCase()));
      }
    } catch {
      this.includeProcessNames = new Set();
    }

    const rawExcludeSub = localStorage.getItem('p2sharer_audio_exclude_sub_keys');
    if (rawExcludeSub !== null) {
      try {
        const savedExSub = JSON.parse(rawExcludeSub);
        if (Array.isArray(savedExSub)) {
          this.excludeSubProcessKeys = new Set(savedExSub.map((k: string) => k.toLowerCase()));
        } else {
          this.excludeSubProcessKeys = new Set(DEFAULT_AUDIO_SUB_EXCLUSIONS);
        }
      } catch {
        this.excludeSubProcessKeys = new Set(DEFAULT_AUDIO_SUB_EXCLUSIONS);
      }
    } else {
      this.excludeSubProcessKeys = rawExclude === null ? new Set(DEFAULT_AUDIO_SUB_EXCLUSIONS) : new Set();
    }

    try {
      const savedInSub = JSON.parse(localStorage.getItem('p2sharer_audio_include_sub_keys') || '[]');
      if (Array.isArray(savedInSub)) {
        this.includeSubProcessKeys = new Set(savedInSub.map((k: string) => k.toLowerCase()));
      }
    } catch {
      this.includeSubProcessKeys = new Set();
    }

    const discordVoiceMigrationKey = 'p2sharer_audio_discord_voice_migrated';
    if (localStorage.getItem(discordVoiceMigrationKey) !== 'true') {
      const hadDiscordWholeApp = this.excludeProcessNames.has('discord') || this.excludeProcessNames.has('discord.exe');

      if (hadDiscordWholeApp) {
        this.excludeProcessNames.delete('discord');
        this.excludeProcessNames.delete('discord.exe');
        this.excludeSubProcessKeys.add('discord:voice_audio');
        this.saveAudioFilterPresets();
      }
      if (typeof localStorage.setItem === 'function') {
        try {
          localStorage.setItem(discordVoiceMigrationKey, 'true');
        } catch {
          // ignore storage write errors
        }
      }
    }
  }

  public saveTransmissionDefaults(settings: TransmissionDefaults): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('p2sharer_default_res', settings.resolution);
      localStorage.setItem('p2sharer_default_fps', String(settings.fps));
      localStorage.setItem('p2sharer_default_bitrate', String(settings.bitrate));
      localStorage.setItem('p2sharer_default_quality', String(settings.quality));
      localStorage.setItem('p2sharer_default_cursor', String(settings.cursor));
    }
    this.set((state) => {
      state.currentResolution = state.parseResolution(settings.resolution);
      state.currentFps = settings.fps;
      state.currentBitrate = settings.bitrate;
      state.currentQuality = settings.quality;
    });
  }

  public saveAppearancePreferences(prefs: { animations: boolean; visualEffects: boolean }): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('p2sharer_animations', String(prefs.animations));
      localStorage.setItem('p2sharer_visual_effects', String(prefs.visualEffects));
    }
    this.set((state) => {
      state.animationsEnabled = prefs.animations;
      state.visualEffectsEnabled = prefs.visualEffects;
    });
    applyAppearanceAttributes(prefs.animations, prefs.visualEffects);
  }

  public savePrivacyPreferences(prefs: { homeRoomPresencePolling: boolean; turnFallbackEnabled?: boolean }): void {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('p2sharer_home_room_presence_polling', String(prefs.homeRoomPresencePolling));
      if (typeof prefs.turnFallbackEnabled === 'boolean') {
        localStorage.setItem('p2sharer_turn_fallback', String(prefs.turnFallbackEnabled));
      }
    }
    this.set((state) => {
      state.homeRoomPresencePolling = prefs.homeRoomPresencePolling;
      if (typeof prefs.turnFallbackEnabled === 'boolean') {
        state.turnFallbackEnabled = prefs.turnFallbackEnabled;
      }
    });
  }

  public getDefaultBitrateForResolution(resLabel: string): number {
    switch (resLabel.toLowerCase()) {
      case '4k':
        return 35000;
      case '1440p':
        return 25000;
      case '1080p':
        return 15000;
      case '720p':
        return 8000;
      case '480p':
        return 3000;
      case '360p':
        return 1000;
      default:
        return 15000;
    }
  }

  public parseResolution(resLabel: string): ResolutionConfig {
    const dimensions = /^(\d{2,5})x(\d{2,5})$/.exec(resLabel);
    if (dimensions && Number(dimensions[1]) <= 16384 && Number(dimensions[2]) <= 16384) {
      return { width: Number(dimensions[1]), height: Number(dimensions[2]), label: resLabel };
    }
    if (resLabel === '4k') return { width: 3840, height: 2160, label: '4K' };
    if (resLabel === '1440p') return { width: 2560, height: 1440, label: '1440p' };
    if (resLabel === '720p') return { width: 1280, height: 720, label: '720p' };
    if (resLabel === '480p') return { width: 854, height: 480, label: '480p' };
    if (resLabel === '360p') return { width: 640, height: 360, label: '360p' };
    return { width: 1920, height: 1080, label: '1080p' };
  }

  public saveAudioFilterPresets(): void {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem('p2sharer_audio_filter_full', String(this.isAudioFilterFullAudio));
    localStorage.setItem('p2sharer_audio_filter_mode', this.selectedFilterMode);
    localStorage.setItem('p2sharer_audio_exclude_names', JSON.stringify(Array.from(this.excludeProcessNames)));
    localStorage.setItem('p2sharer_audio_include_names', JSON.stringify(Array.from(this.includeProcessNames)));
    localStorage.setItem('p2sharer_audio_exclude_sub_keys', JSON.stringify(Array.from(this.excludeSubProcessKeys)));
    localStorage.setItem('p2sharer_audio_include_sub_keys', JSON.stringify(Array.from(this.includeSubProcessKeys)));
  }

  public getActiveFilterPids(): number[] {
    return Array.from(this.selectedFilterMode === 'exclude' ? this.excludePids : this.includePids);
  }

  public getActiveFilterNames(): string[] {
    return Array.from(this.selectedFilterMode === 'exclude' ? this.excludeProcessNames : this.includeProcessNames);
  }

  public getActiveFilterSubKeys(): string[] {
    return Array.from(this.selectedFilterMode === 'exclude' ? this.excludeSubProcessKeys : this.includeSubProcessKeys);
  }

  public getTurnConfig(): TurnConfig {
    const fallbackEnabled =
      typeof localStorage === 'undefined' || localStorage.getItem('p2sharer_turn_fallback') !== 'false';
    if (typeof localStorage === 'undefined') {
      return { enabled: false, forceRelay: false, fallbackEnabled };
    }
    const isTurnEnabled = localStorage.getItem('p2sharer_turn_enabled') === 'true';
    const rawTurnUrl = parseTurnUrls(localStorage.getItem('p2sharer_turn_url') || '').join('\n');

    return {
      enabled: isTurnEnabled && Boolean(rawTurnUrl),
      url: isTurnEnabled ? rawTurnUrl : undefined,
      username: isTurnEnabled ? localStorage.getItem('p2sharer_turn_user') || undefined : undefined,
      credential: isTurnEnabled ? localStorage.getItem('p2sharer_turn_cred') || undefined : undefined,
      forceRelay: isTurnEnabled && localStorage.getItem('p2sharer_turn_force_relay') === 'true',
      fallbackEnabled,
    };
  }
}

export const stateStore = StateStore.getInstance();
