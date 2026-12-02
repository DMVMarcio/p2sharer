import { isTauri } from '@tauri-apps/api/core';
import { useContentPresence } from '../../../hooks/presence/useContentPresence';
import { useModalDialogBehavior } from '../../common/overlays/useModalDialogBehavior';
import { profileStats } from '../../../core/profile/profile_stats';
import { NICKNAME_STYLE_KEY } from '../../../core/profile/nickname_style';
import { profileImages, profileBanners, type ProfileDraft } from '../../../core/profile/profile_image';
import type { BannerDraft } from '../../common/profile/ProfileBannerEditor';
import { ProfileImageEditor } from '../../common/profile/ProfileImageEditor';
import { getLanguage, setLanguage, t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import {
  getEncoderPreference,
  getVideoCodecPreference,
  getWindowDxgiFallbackPreference,
  normalizeEncoderPreference,
  normalizeVideoCodecPreference,
  saveEncoderPreference,
  saveVideoCodecPreference,
  saveWindowDxgiFallbackPreference,
  type EncoderPreference,
  type NativeEncoderSupport,
  type VideoCodecPreference,
} from '../../../core/media/encoder_preferences';
import { streamDrawingLimit } from '../../../core/stream/stream_pointer';
import { Select } from '../../common/inputs/Select';
import React, { useState, useEffect } from 'react';
import { invoke } from '../../../platform/commands.ts';
import { useModal, modalManager } from '../../../hooks/useModal';
import { useAppTheme } from '../../../hooks/useAppTheme';
import { roomService } from '../../../services/room_service';
import { INITIAL_TRANSMISSION_DEFAULTS, stateStore } from '../../../core/state_store';
import { soundEffects } from '../../../ui/sound_effects';
import { showToast } from '../../../hooks/useToast';
import { EMOJI_PACKS, EmojiPack, getEmojiPack, saveEmojiPack } from '../../../core/emoji/emoji_preferences';
import {
  getTransferSpeedUnit,
  saveTransferSpeedUnit,
  type TransferSpeedUnit,
} from '../../../core/network/transfer_speed';
import { EmojiGlyph } from '../../common/emoji/EmojiGlyph';
import {
  loadRendezvousPreferences,
  saveRendezvousPreferences,
  validateRendezvousPreferences,
} from '../../../p2p/relay_preferences.ts';
import { clearTurnFallbackCache, isValidTurnUrl, parseTurnUrls } from '../../../p2p/ice_config.ts';
import { appUpdates } from '../../../services/app_updates';
import { automaticUpdateChecks, betaUpdateChecks } from '../../../core/app_updates';
import { ApplicationSettings } from './ApplicationSettings';
import { AppearanceSettingsPane } from './AppearanceSettingsPane';
import { AudioSettingsPane } from './AudioSettingsPane';
import { StreamSettingsPane } from './StreamSettingsPane';
import { RemoteControlSettingsPane } from './RemoteControlSettingsPane';
import { NetworkSettingsPane } from './NetworkSettingsPane';
import { DiagnosticsSettingsPane } from './DiagnosticsSettingsPane';
import { useAppUpdates } from '../../../hooks/useAppUpdates';
import { Keyboard, Mic, MonitorCog, ShieldCheck } from 'lucide-react';
import { StatusNotice } from '../../common/feedback/StatusNotice';
import { useRoom } from '../../../hooks/useRoom';
import { loadRemoteControlHostDefaults, saveRemoteControlHostDefaults } from '../../../core/stream/remote_control';
import { loadInputBindings, saveInputBindings } from '../../../core/ui/input_bindings';
import { KeybindingsSettingsPane, type InputBindingsSubTab } from './KeybindingsSettingsPane';
import { CommunicationSettingsPane } from './CommunicationSettingsPane';
import {
  loadVoicePreferences,
  saveVoicePreferences,
  type VoicePreferences,
} from '../../../core/media/voice_preferences';

type SettingsTabId =
  | 'profile'
  | 'application'
  | 'privacy'
  | 'conversations'
  | 'appearance'
  | 'audio'
  | 'communication'
  | 'stream'
  | 'remoteControl'
  | 'inputBindings'
  | 'network'
  | 'diagnostics';

const VALID_SETTINGS_TABS = new Set<SettingsTabId>([
  'profile',
  'application',
  'privacy',
  'conversations',
  'appearance',
  'audio',
  'communication',
  'stream',
  'remoteControl',
  'inputBindings',
  'network',
  'diagnostics',
]);

export const SettingsModal: React.FC = () => {
  useLocale();
  const [nicknameStyle, setNicknameStyle] = useState(() => stateStore.nicknameStyle);
  const { closeModal, isClosing } = useModal();
  const { themeMode, accentColor, backgroundColor, setThemeMode, setAccentColor, setBackgroundColor } = useAppTheme();

  const [activeTab, setActiveTab] = useState<
    | 'profile'
    | 'application'
    | 'privacy'
    | 'conversations'
    | 'appearance'
    | 'audio'
    | 'communication'
    | 'stream'
    | 'remoteControl'
    | 'inputBindings'
    | 'network'
    | 'diagnostics'
  >(() => {
    const requested = modalManager?.getSettingsInitialTab?.() as SettingsTabId | null | undefined;
    return requested && VALID_SETTINGS_TABS.has(requested) ? requested : 'profile';
  });
  const [voicePrefsDraft, setVoicePrefsDraft] = useState<VoicePreferences>(() => loadVoicePreferences());
  const [homeRoomPresencePolling, setHomeRoomPresencePolling] = useState(() => stateStore.homeRoomPresencePolling);
  const [turnFallbackEnabled, setTurnFallbackEnabled] = useState(() => stateStore.turnFallbackEnabled);
  const [inputBindingsDraft, setInputBindingsDraft] = useState(loadInputBindings);
  const [inputBindingsSubTab, setInputBindingsSubTab] = useState<InputBindingsSubTab>('keyboard');
  const {
    remoteControlGamepadDriverAvailable,
    remoteControlGamepadDriverInstallStage,
    remoteControlGamepadDriverNeedsReboot,
    recheckRemoteControlGamepadDriver,
    installRemoteControlGamepadDriver,
  } = useRoom();
  const [rcDefaults, setRcDefaults] = useState(loadRemoteControlHostDefaults);

  // Form states initialized once upon mounting
  useEffect(
    () => () => {
      void invoke('discard_profile_image').catch(() => {});
    },
    [],
  );
  const [profileDraft, setProfileDraft] = useState<ProfileDraft | null>(null);
  const [bannerDraft, setBannerDraft] = useState<BannerDraft>(() => ({
    image: null,
    remove: false,
    enabled: profileBanners.local.bannerEnabled !== false,
    blur: profileBanners.local.bannerBlur === true,
  }));
  const [profileColor, setProfileColor] = useState(profileImages.local.color);
  const [profileCardColor, setProfileCardColor] = useState<string | null>(profileImages.local.cardColor ?? null);
  const [profileRemove, setProfileRemove] = useState(false);
  const [showProfileStats, setShowProfileStats] = useState(profileStats.isSharing);
  const [profileBusy, setProfileBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    void profileImages.ready.then(() => {
      setProfileColor(profileImages.local.color);
      setProfileCardColor(profileImages.local.cardColor ?? null);
    });
  }, []);
  useEffect(() => {
    void profileBanners.ready.then(() =>
      setBannerDraft((current) => ({
        ...current,
        enabled: profileBanners.local.bannerEnabled !== false,
        blur: profileBanners.local.bannerBlur === true,
      })),
    );
  }, []);
  const [nick, setNick] = useState(() => stateStore.username);
  const [language, setLanguageDraft] = useState(getLanguage);
  const [autoUpdates, setAutoUpdates] = useState(automaticUpdateChecks);
  const [betaUpdates, setBetaUpdates] = useState(betaUpdateChecks);
  const update = useAppUpdates();
  const updateBusy = ['downloading', 'installing'].includes(update.status);
  const [emojiPack, setEmojiPack] = useState<EmojiPack>(getEmojiPack);
  const [transferSpeedUnit, setTransferSpeedUnit] = useState<TransferSpeedUnit>(getTransferSpeedUnit);
  const [sfxEnabled, setSfxEnabled] = useState(() => soundEffects.getEnabled());
  const [soundEvents, setSoundEvents] = useState(() => soundEffects.getEventPreferences());
  const [sfxVolume, setSfxVolume] = useState(() => Math.round(soundEffects.getVolume() * 100));
  const [animationsEnabled, setAnimationsEnabled] = useState(() => stateStore.animationsEnabled);
  const [visualEffectsEnabled, setVisualEffectsEnabled] = useState(() => stateStore.visualEffectsEnabled);

  const [defaultRes, setDefaultRes] = useState(
    () => localStorage.getItem('p2sharer_default_res') || INITIAL_TRANSMISSION_DEFAULTS.resolution,
  );
  const [rememberTransmissionSettings, setRememberTransmissionSettings] = useState(
    () => stateStore.rememberTransmissionSettings,
  );
  const [defaultFps, setDefaultFps] = useState(
    () => localStorage.getItem('p2sharer_default_fps') || String(INITIAL_TRANSMISSION_DEFAULTS.fps),
  );
  const [defaultBitrate, setDefaultBitrate] = useState(
    () =>
      localStorage.getItem('p2sharer_default_bitrate') || String(stateStore.getDefaultBitrateForResolution(defaultRes)),
  );
  const [defaultQuality, setDefaultQuality] = useState(() => localStorage.getItem('p2sharer_default_quality') || '90');
  const [participantCursors, setParticipantCursors] = useState(() => stateStore.allowParticipantCursors);
  const [drawingLimit, setDrawingLimit] = useState(() => stateStore.participantDrawingLimit);
  const [participantDrawings, setParticipantDrawings] = useState(() => stateStore.allowParticipantDrawings);
  const [participantPings, setParticipantPings] = useState(() => stateStore.allowParticipantPings);
  const [encoder, setEncoder] = useState<EncoderPreference>(() => getEncoderPreference());
  const [encoderSupport, setEncoderSupport] = useState<NativeEncoderSupport | null>(null);
  const [videoCodec, setVideoCodec] = useState<VideoCodecPreference>(() => getVideoCodecPreference());
  const [windowDxgiFallback, setWindowDxgiFallback] = useState(getWindowDxgiFallbackPreference);
  const [encoderProbeDone, setEncoderProbeDone] = useState(false);
  const [defaultCursor, setDefaultCursor] = useState(() => localStorage.getItem('p2sharer_default_cursor') !== 'false');

  const [turnEnabled, setTurnEnabled] = useState(() => localStorage.getItem('p2sharer_turn_enabled') === 'true');
  const [turnUrl, setTurnUrl] = useState(() => localStorage.getItem('p2sharer_turn_url') || '');
  const [turnUser, setTurnUser] = useState(() => localStorage.getItem('p2sharer_turn_user') || '');
  const [turnCred, setTurnCred] = useState(() => localStorage.getItem('p2sharer_turn_cred') || '');
  const [turnForceRelay, setTurnForceRelay] = useState(
    () => localStorage.getItem('p2sharer_turn_force_relay') === 'true',
  );
  const [rendezvousPreferences, setRendezvousPreferences] = useState(loadRendezvousPreferences);

  const [logPath, setLogPath] = useState(t('message.fc228b3fc51f'));

  useEffect(() => {
    if (!isTauri()) return;
    invoke<string>('get_log_file_path')
      .then((path) => setLogPath(path))
      .catch(() => setLogPath(t('message.847ad4c50b0d')));
  }, []);

  useEffect(() => {
    if (!isTauri()) {
      setEncoderProbeDone(true);
      return;
    }
    let mounted = true;
    invoke<NativeEncoderSupport>('get_native_encoder_support')
      .then((support) => {
        if (!mounted) return;
        getEncoderPreference(support.driver_api_available);
        setEncoderSupport(support);
        setEncoder((value) => normalizeEncoderPreference(value, support.driver_api_available));
        setVideoCodec((value) => normalizeVideoCodecPreference(value, support.supported_codecs));
      })
      .catch(() => {
        if (mounted) {
          getEncoderPreference(false);
          setEncoder((value) => normalizeEncoderPreference(value, false));
        }
      })
      .finally(() => {
        if (mounted) setEncoderProbeDone(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const handleSave = async () => {
    if (saving || profileBusy) return;
    const turnUrls = parseTurnUrls(turnUrl);
    if (turnEnabled && (turnUrls.length === 0 || turnUrls.some((url) => !isValidTurnUrl(url)))) {
      setActiveTab('network');
      showToast(t('message.9c08044c6966'));
      return;
    }
    if (turnEnabled && (!turnUser.trim() || !turnCred.trim())) {
      setActiveTab('network');
      showToast(t('message.ae469ffded19'));
      return;
    }
    const rendezvousError = validateRendezvousPreferences(rendezvousPreferences);
    if (rendezvousError) {
      setActiveTab('network');
      showToast(rendezvousError);
      return;
    }
    setSaving(true);
    try {
      if (
        bannerDraft.image ||
        bannerDraft.remove ||
        bannerDraft.enabled !== (profileBanners.local.bannerEnabled !== false) ||
        bannerDraft.blur !== (profileBanners.local.bannerBlur === true)
      ) {
        await profileBanners.save(
          bannerDraft.image,
          profileBanners.local.color,
          bannerDraft.remove,
          null,
          bannerDraft.enabled,
          bannerDraft.blur,
        );
      }
      await profileImages.save(profileDraft, profileColor, profileRemove, profileCardColor);
    } catch {
      setSaving(false);
      showToast(t('profile.saveFailed'), 3500, 'error');
      return;
    }
    profileStats.setSharing(showProfileStats);
    // Save username
    if (nick.trim()) {
      stateStore.set((s) => {
        s.username = nick.trim();
      });
      localStorage.setItem('p2sharer_username', nick.trim());
    }

    localStorage.setItem(NICKNAME_STYLE_KEY, JSON.stringify(nicknameStyle));
    stateStore.set((s) => {
      s.nicknameStyle = nicknameStyle;
    });
    roomService.roomManager?.refreshProfile();

    stateStore.saveAppearancePreferences({ animations: animationsEnabled, visualEffects: visualEffectsEnabled });

    // Save SFX
    saveEmojiPack(emojiPack);
    saveTransferSpeedUnit(transferSpeedUnit);
    appUpdates.setPreferences(autoUpdates, betaUpdates);
    stateStore.savePrivacyPreferences({ homeRoomPresencePolling, turnFallbackEnabled });
    if (!turnFallbackEnabled) clearTurnFallbackCache();
    soundEffects.setEnabled(sfxEnabled);
    soundEffects.setEventPreferences(soundEvents);
    soundEffects.setVolume(sfxVolume / 100);
    const savedVoicePrefs = saveVoicePreferences(voicePrefsDraft);
    void roomService.voice.applyVoicePreferences?.(savedVoicePrefs, true);

    localStorage.setItem('p2sharer_participant_cursors', String(participantCursors));
    localStorage.setItem('p2sharer_drawing_limit', String(streamDrawingLimit(drawingLimit)));
    localStorage.setItem('p2sharer_participant_drawings', String(participantDrawings));
    localStorage.setItem('p2sharer_participant_pings', String(participantPings));
    stateStore.set((s) => {
      s.allowParticipantCursors = participantCursors;
      s.allowParticipantPings = participantPings;
      s.allowParticipantDrawings = participantDrawings;
      s.participantDrawingLimit = streamDrawingLimit(drawingLimit);
    });
    roomService.pointers.refreshStreamPointerPermissions();

    saveEncoderPreference(encoder);
    saveVideoCodecPreference(videoCodec);
    saveWindowDxgiFallbackPreference(windowDxgiFallback);

    // Save Stream defaults
    localStorage.setItem('p2sharer_remember_transmission_settings', String(rememberTransmissionSettings));
    stateStore.rememberTransmissionSettings = rememberTransmissionSettings;
    stateStore.saveTransmissionDefaults({
      resolution: defaultRes,
      fps: Number(defaultFps),
      bitrate: Number(defaultBitrate),
      quality: Number(defaultQuality),
      cursor: defaultCursor,
    });

    saveRemoteControlHostDefaults(rcDefaults);
    void roomService.remoteControl.setRemoteControlHostPriorityEnabled(rcDefaults.hostPriorityEnabled);
    saveInputBindings(inputBindingsDraft);

    // Save TURN
    localStorage.setItem('p2sharer_turn_enabled', turnEnabled ? 'true' : 'false');
    localStorage.setItem('p2sharer_turn_url', turnUrls.join('\n'));
    localStorage.setItem('p2sharer_turn_user', turnUser.trim());
    localStorage.setItem('p2sharer_turn_cred', turnCred.trim());
    localStorage.setItem('p2sharer_turn_force_relay', turnForceRelay ? 'true' : 'false');
    saveRendezvousPreferences(rendezvousPreferences);

    setSaving(false);
    setLanguage(language);
    closeModal();
    showToast(t('message.3f84cec002ac'), 3500, 'success');
  };

  const handleOpenLatestLog = async () => {
    try {
      await invoke('open_latest_log');
    } catch (err) {
      showToast(t('message.1d56d35310c9', { v0: err }), 3500, 'error');
    }
  };

  const handleOpenLogFolder = async () => {
    try {
      await invoke('open_log_folder');
    } catch (err) {
      showToast(t('message.1d56d35310c9', { v0: err }), 3500, 'error');
    }
  };

  const handleClearLog = async () => {
    try {
      await invoke('clear_log_file');
      showToast(t('message.0485a9c10162'), 3500, 'success');
    } catch (err) {
      showToast(t('message.1d56d35310c9', { v0: err }), 3500, 'error');
    }
  };

  const handleOpenDiagnosticsShortcut = (tab: 'network' | 'stream', targetId: string) => {
    setActiveTab(tab);
    window.setTimeout(() => {
      document.getElementById(targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 220);
  };

  const panePresence = useContentPresence(activeTab);
  const dialogRef = useModalDialogBehavior(closeModal, saving || profileBusy || isClosing, false);

  return (
    <div className={`modal-overlay ${isClosing ? 'closing' : ''}`} id="modal-settings">
      <div className="modal-card modal-settings" ref={dialogRef} inert={isClosing || undefined}>
        <div className="modal-header">
          <div className="modal-header-icon">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
          </div>
          <div>
            <h2>{t('message.76b0fb6ad189')}</h2>
            <p className="modal-subtitle">{t('message.1c345b3f945c')}</p>
          </div>
          <button className="btn-close" id="btn-close-settings" disabled={saving || profileBusy} onClick={closeModal}>
            &times;
          </button>
        </div>

        <div className="modal-body-settings-layout">
          {/* Left Vertical Sidebar Tabs */}
          <nav className="settings-nav-sidebar">
            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'profile' ? 'active' : ''}`}
              onClick={() => setActiveTab('profile')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
                <circle cx="12" cy="7" r="4" />
              </svg>
              <span>{t('message.00d551e63dd5')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'conversations' ? 'active' : ''}`}
              onClick={() => setActiveTab('conversations')}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8A8.5 8.5 0 0 1 8.7 3.9a8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
              </svg>
              <span>{t('message.071f649adb47')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'appearance' ? 'active' : ''}`}
              onClick={() => setActiveTab('appearance')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2" />
                <path d="M12 20v2" />
                <path d="m4.93 4.93 1.41 1.41" />
                <path d="m17.66 17.66 1.41 1.41" />
                <path d="M2 12h2" />
                <path d="M20 12h2" />
                <path d="m6.34 17.66-1.41 1.41" />
                <path d="m19.07 4.93-1.41 1.41" />
              </svg>
              <span>{t('message.04f9f0a78dbe')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'audio' ? 'active' : ''}`}
              onClick={() => setActiveTab('audio')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
              </svg>
              <span>{t('message.a11f1b879793')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'communication' ? 'active' : ''}`}
              onClick={() => setActiveTab('communication')}
            >
              <Mic size={16} aria-hidden="true" />
              <span>{t('voice.settingsTab')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'stream' ? 'active' : ''}`}
              onClick={() => setActiveTab('stream')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect width="20" height="14" x="2" y="3" rx="2" />
                <line x1="8" x2="16" y1="21" y2="21" />
                <line x1="12" x2="12" y1="17" y2="21" />
              </svg>
              <span>{t('message.15589e9e374d')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'remoteControl' ? 'active' : ''}`}
              onClick={() => setActiveTab('remoteControl')}
              hidden={!isTauri()}
            >
              <MonitorCog size={16} aria-hidden="true" />
              <span>{t('remoteControl.settingsTab')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'inputBindings' ? 'active' : ''}`}
              onClick={() => setActiveTab('inputBindings')}
            >
              <Keyboard size={16} aria-hidden="true" />
              <span>{t('inputBindings.tabLabel')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'network' ? 'active' : ''}`}
              onClick={() => setActiveTab('network')}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <line x1="2" x2="22" y1="12" y2="12" />
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
              </svg>
              <span>{t('message.55393a891023')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'diagnostics' ? 'active' : ''}`}
              onClick={() => setActiveTab('diagnostics')}
              hidden={!isTauri()}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
              </svg>
              <span>{t('message.2a5815044d04')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'privacy' ? 'active' : ''}`}
              onClick={() => setActiveTab('privacy')}
            >
              <ShieldCheck size={16} aria-hidden="true" />
              <span>{t('privacy.tabLabel')}</span>
            </button>

            <button
              type="button"
              disabled={profileBusy || saving}
              className={`settings-nav-item ${activeTab === 'application' ? 'active' : ''}`}
              onClick={() => setActiveTab('application')}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M3 9h18M9 9v12" />
              </svg>
              <span>{t('message.82929ebe1446')}</span>
            </button>
          </nav>

          {/* Right Content Panes */}
          <div
            key={panePresence.value}
            className={`settings-tab-content-area content-transition ${panePresence.closing ? 'content-exiting' : ''}`}
            inert={panePresence.closing || undefined}
            aria-hidden={panePresence.closing || undefined}
          >
            {/* TAB 1: PERFIL */}
            {panePresence.value === 'profile' && (
              <div className="settings-tab-pane active" id="settings-pane-profile">
                <div className="settings-pane-header">
                  <h3 className="settings-pane-title">{t('message.d16122f3087d')}</h3>
                </div>

                <ProfileImageEditor
                  name={nick}
                  draft={profileDraft}
                  color={profileColor}
                  remove={profileRemove}
                  banner={bannerDraft}
                  onBanner={setBannerDraft}
                  onDraft={setProfileDraft}
                  onColor={setProfileColor}
                  onRemove={setProfileRemove}
                  onBusy={setProfileBusy}
                  disabled={saving || profileBusy}
                  onNameChange={setNick}
                  cardColor={profileCardColor}
                  onCardColor={setProfileCardColor}
                  nicknameStyle={nicknameStyle}
                  onNicknameStyle={setNicknameStyle}
                />
                <label className="settings-switch-row" htmlFor="profile-stats-visible">
                  <span className="settings-switch-title">{t('profile.stats.visible')}</span>
                  <div className="modern-switch">
                    <input
                      autoComplete="off"
                      type="checkbox"
                      id="profile-stats-visible"
                      checked={showProfileStats}
                      disabled={saving || profileBusy}
                      onChange={(event) => setShowProfileStats(event.target.checked)}
                    />
                    <span className="switch-slider" />
                  </div>
                </label>
              </div>
            )}

            {panePresence.value === 'application' && (
              <ApplicationSettings
                language={language}
                onLanguageChange={setLanguageDraft}
                automatic={autoUpdates}
                includePrereleases={betaUpdates}
                onAutomaticChange={setAutoUpdates}
                onPrereleasesChange={setBetaUpdates}
              />
            )}
            {panePresence.value === 'privacy' && (
              <div className="settings-tab-pane active" id="settings-pane-privacy">
                <div className="settings-pane-header">
                  <h3 className="settings-pane-title">{t('privacy.title')}</h3>
                  <p className="settings-pane-desc">{t('privacy.subtitle')}</p>
                </div>
                <div className="settings-row">
                  <label className="settings-switch-row" htmlFor="settings-home-room-presence">
                    <div className="settings-switch-label-group">
                      <span className="settings-switch-title">{t('privacy.homeRoomPresenceTitle')}</span>
                      <span className="settings-switch-subtitle">{t('privacy.homeRoomPresenceDesc')}</span>
                    </div>
                    <div className="modern-switch">
                      <input
                        autoComplete="off"
                        type="checkbox"
                        id="settings-home-room-presence"
                        checked={homeRoomPresencePolling}
                        disabled={saving || profileBusy}
                        onChange={(event) => setHomeRoomPresencePolling(event.target.checked)}
                      />
                      <span className="switch-slider" />
                    </div>
                  </label>
                  <label className="settings-switch-row" htmlFor="settings-privacy-turn-fallback">
                    <div className="settings-switch-label-group">
                      <span className="settings-switch-title">{t('privacy.turnFallbackTitle')}</span>
                      <span className="settings-switch-subtitle">{t('privacy.turnFallbackDesc')}</span>
                    </div>
                    <div className="modern-switch">
                      <input
                        autoComplete="off"
                        type="checkbox"
                        id="settings-privacy-turn-fallback"
                        checked={turnFallbackEnabled}
                        disabled={saving || profileBusy}
                        onChange={(event) => setTurnFallbackEnabled(event.target.checked)}
                      />
                      <span className="switch-slider" />
                    </div>
                  </label>
                </div>
                <StatusNotice>{t('privacy.roomTrustNotice')}</StatusNotice>
              </div>
            )}

            {panePresence.value === 'conversations' && (
              <div className="settings-tab-pane active" id="settings-pane-conversations">
                <div className="settings-pane-header">
                  <h3 className="settings-pane-title">{t('message.071f649adb47')}</h3>
                  <p className="settings-pane-desc">{t('message.5aa1310a795e')}</p>
                </div>
                <div className="settings-row">
                  <span className="settings-label" id="settings-emoji-pack-label">
                    {t('message.17b7ebaab99f')}
                  </span>
                  <div className="emoji-pack-options" role="radiogroup" aria-labelledby="settings-emoji-pack-label">
                    {EMOJI_PACKS.map((pack) => (
                      <button
                        key={pack.id}
                        type="button"
                        className={`emoji-pack-option ${emojiPack === pack.id ? 'active' : ''}`}
                        role="radio"
                        aria-checked={emojiPack === pack.id}
                        onClick={() => setEmojiPack(pack.id)}
                      >
                        <span className="emoji-pack-preview" aria-hidden="true">
                          <EmojiGlyph emoji="😀" pack={pack.id} size={23} />
                          <EmojiGlyph emoji="❤️" pack={pack.id} size={23} />
                          <EmojiGlyph emoji="🎉" pack={pack.id} size={23} />
                        </span>
                        <span className="emoji-pack-copy">
                          <strong>{pack.name}</strong>
                          <small>{pack.description}</small>
                        </span>
                        <span className="emoji-pack-radio" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                  <p className="field-info-text">{t('message.9c809ba3f687')}</p>
                </div>
                <div className="settings-row">
                  <label className="settings-label" htmlFor="settings-transfer-speed-unit">
                    {t('message.68c769864a58')}
                  </label>
                  <Select
                    id="settings-transfer-speed-unit"
                    className="select-input-sm"
                    value={transferSpeedUnit}
                    onValueChange={(value) => setTransferSpeedUnit(value as TransferSpeedUnit)}
                    options={[
                      {
                        value: 'MB',
                        get label() {
                          return t('message.762d9990529f');
                        },
                      },
                      {
                        value: 'Mb',
                        get label() {
                          return t('message.40040115a717');
                        },
                      },
                    ]}
                  />
                </div>
              </div>
            )}

            {/* TAB 2: APARÊNCIA */}
            {panePresence.value === 'appearance' && (
              <AppearanceSettingsPane
                themeMode={themeMode}
                onThemeModeChange={setThemeMode}
                backgroundColor={backgroundColor}
                onBackgroundColorChange={setBackgroundColor}
                accentColor={accentColor}
                onAccentColorChange={setAccentColor}
                animationsEnabled={animationsEnabled}
                onAnimationsEnabledChange={setAnimationsEnabled}
                visualEffectsEnabled={visualEffectsEnabled}
                onVisualEffectsEnabledChange={setVisualEffectsEnabled}
                disabled={saving || profileBusy}
              />
            )}

            {/* Sound settings */}
            {panePresence.value === 'audio' && (
              <AudioSettingsPane
                sfxEnabled={sfxEnabled}
                onSfxEnabledChange={setSfxEnabled}
                sfxVolume={sfxVolume}
                onSfxVolumeChange={setSfxVolume}
                soundEvents={soundEvents}
                onSoundEventChange={(event, enabled) => setSoundEvents((current) => ({ ...current, [event]: enabled }))}
              />
            )}

            {/* TAB 4: COMUNICAÇÃO */}
            {panePresence.value === 'communication' && (
              <CommunicationSettingsPane
                value={voicePrefsDraft}
                onChange={setVoicePrefsDraft}
                disabled={saving || profileBusy}
              />
            )}

            {/* TAB 5: TRANSMISSÃO */}
            {panePresence.value === 'stream' && (
              <StreamSettingsPane
                rememberTransmissionSettings={rememberTransmissionSettings}
                onRememberTransmissionSettingsChange={setRememberTransmissionSettings}
                defaultRes={defaultRes}
                onDefaultResChange={setDefaultRes}
                defaultFps={defaultFps}
                onDefaultFpsChange={setDefaultFps}
                defaultBitrate={defaultBitrate}
                onDefaultBitrateChange={setDefaultBitrate}
                defaultQuality={defaultQuality}
                onDefaultQualityChange={setDefaultQuality}
                defaultCursor={defaultCursor}
                onDefaultCursorChange={setDefaultCursor}
                participantCursors={participantCursors}
                onParticipantCursorsChange={setParticipantCursors}
                participantDrawings={participantDrawings}
                onParticipantDrawingsChange={setParticipantDrawings}
                participantPings={participantPings}
                onParticipantPingsChange={setParticipantPings}
                drawingLimit={drawingLimit}
                onDrawingLimitChange={setDrawingLimit}
                encoder={encoder}
                onEncoderChange={setEncoder}
                encoderSupport={encoderSupport}
                encoderProbeDone={encoderProbeDone}
                videoCodec={videoCodec}
                onVideoCodecChange={setVideoCodec}
                windowDxgiFallback={windowDxgiFallback}
                onWindowDxgiFallbackChange={setWindowDxgiFallback}
              />
            )}

            {/* TAB: CONTROLE REMOTO */}
            {panePresence.value === 'remoteControl' && (
              <RemoteControlSettingsPane
                rcDefaults={rcDefaults}
                onChange={setRcDefaults}
                driverAvailable={remoteControlGamepadDriverAvailable}
                installStage={remoteControlGamepadDriverInstallStage}
                needsReboot={remoteControlGamepadDriverNeedsReboot}
                onInstall={installRemoteControlGamepadDriver}
                onRecheck={recheckRemoteControlGamepadDriver}
              />
            )}

            {/* TAB: ATALHOS E GAMEPAD */}
            {panePresence.value === 'inputBindings' && (
              <KeybindingsSettingsPane
                value={inputBindingsDraft}
                onChange={setInputBindingsDraft}
                subTab={inputBindingsSubTab}
                onSubTabChange={setInputBindingsSubTab}
              />
            )}

            {/* TAB 5: REDE & TURN */}
            {panePresence.value === 'network' && (
              <NetworkSettingsPane
                turnFallbackEnabled={turnFallbackEnabled}
                onTurnFallbackEnabledChange={setTurnFallbackEnabled}
                turnEnabled={turnEnabled}
                onTurnEnabledChange={setTurnEnabled}
                turnUrl={turnUrl}
                onTurnUrlChange={setTurnUrl}
                turnUser={turnUser}
                onTurnUserChange={setTurnUser}
                turnCred={turnCred}
                onTurnCredChange={setTurnCred}
                turnForceRelay={turnForceRelay}
                onTurnForceRelayChange={setTurnForceRelay}
                rendezvousPreferences={rendezvousPreferences}
                onRendezvousPreferencesChange={setRendezvousPreferences}
                disabled={saving || profileBusy}
              />
            )}

            {/* TAB 6: DIAGNÓSTICO & LOGS */}
            {panePresence.value === 'diagnostics' && (
              <DiagnosticsSettingsPane
                logPath={logPath}
                onOpenLatestLog={handleOpenLatestLog}
                onOpenLogFolder={handleOpenLogFolder}
                onClearLog={handleClearLog}
                onOpenShortcut={handleOpenDiagnosticsShortcut}
              />
            )}
          </div>
        </div>

        <div className="modal-footer">
          <button
            type="button"
            className="btn btn-secondary"
            id="btn-cancel-settings"
            disabled={saving || profileBusy}
            onClick={closeModal}
          >
            {t('message.0f2bd88ef0ac')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            id="btn-save-settings"
            aria-busy={saving}
            disabled={updateBusy || saving || profileBusy}
            onClick={() => void handleSave()}
          >
            {saving && <span className="loading-spinner" aria-hidden="true" />}
            {t(saving ? 'profile.saving' : 'message.f28b2e26db4d')}
          </button>
        </div>
      </div>
    </div>
  );
};
