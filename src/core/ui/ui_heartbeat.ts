import { invoke, isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { getLanguage } from '../../i18n/index.ts';

const INTERVAL_MS = 1000;
const FRAME_LIMIT_MS = 3000;

/**
 * Tells the native watchdog that this page still runs. A frame is requested along with each beat
 * because a page can keep its timers while it no longer draws or takes clicks.
 */
export function startUiHeartbeat(): void {
  if (!isTauri() || getCurrentWindow().label !== 'main') return;
  let lastFrame = performance.now();
  let framePending = false;
  const beat = () => {
    if (!framePending) {
      framePending = true;
      requestAnimationFrame(() => {
        framePending = false;
        lastFrame = performance.now();
      });
    }
    const rendering = performance.now() - lastFrame < FRAME_LIMIT_MS;
    void invoke('ui_heartbeat', { rendering, language: getLanguage() }).catch(() => {});
  };
  beat();
  setInterval(beat, INTERVAL_MS);
}
