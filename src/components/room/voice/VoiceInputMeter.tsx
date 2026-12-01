import React, { useSyncExternalStore } from 'react';
import { t } from '../../../i18n';
import { voiceManager } from '../../../audio/voice_manager';
import type { VoicePreferences } from '../../../core/media/voice_preferences';

const subscribe = (listener: () => void) => voiceManager.subscribe(listener);
const snapshot = () => voiceManager.getSnapshot();

/**
 * Live input level meter. It subscribes to the voice manager itself because the level
 * changes about 20 times per second; only this element re-renders for it.
 */
export const VoiceInputMeter: React.FC<{ preferences: VoicePreferences }> = ({ preferences }) => {
  const voice = useSyncExternalStore(subscribe, snapshot, snapshot);
  const meterActive = voice.micTestActive || (voice.inVoice && !voice.micMuted);
  const meterPercent = meterActive ? Math.max(0, Math.min(100, voice.inputLevelDb + 100)) : 0;
  const thresholdPercent = Math.max(
    0,
    Math.min(100, (preferences.autoSensitivity ? voice.effectiveThresholdDb : preferences.sensitivityDb) + 100),
  );
  const gateOpen = meterActive && (voice.micTestActive ? voice.isTestGateOpen : voice.isLocalSpeaking);
  return (
    <div
      className="voice-meter-track"
      role="meter"
      aria-label={t('voice.inputMeterAria')}
      aria-valuemin={-100}
      aria-valuemax={0}
      aria-valuenow={meterActive ? voice.inputLevelDb : -100}
    >
      <div className={`voice-meter-fill${gateOpen ? ' is-active' : ''}`} style={{ width: `${meterPercent}%` }} />
      <div className="voice-meter-threshold" style={{ left: `${thresholdPercent}%` }} aria-hidden="true" />
    </div>
  );
};
