import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

// Lets the fullscreen listener restore the native window before it is minimized, so the
// restore does not bring the window straight back.
const FULLSCREEN_EXIT_SETTLE_MS = 250;

type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
};

/**
 * Gives the desktop back to someone controlling a remote screen: leaves fullscreen, drops
 * keyboard focus and minimizes P2Sharer. Leaving the focused window also releases the
 * immersive keyboard hook, so Alt+Tab and the Windows key work again.
 */
export async function leaveRemoteControlWindow(): Promise<void> {
  const doc = document as FullscreenDocument;
  let wasFullscreen = false;
  try {
    if (doc.fullscreenElement) {
      wasFullscreen = true;
      await doc.exitFullscreen();
    } else if (doc.webkitFullscreenElement) {
      wasFullscreen = true;
      await doc.webkitExitFullscreen?.();
    }
  } catch {}
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  if (!isTauri()) return;
  if (wasFullscreen) await new Promise((resolve) => window.setTimeout(resolve, FULLSCREEN_EXIT_SETTLE_MS));
  try {
    await getCurrentWindow().minimize();
  } catch {}
}
