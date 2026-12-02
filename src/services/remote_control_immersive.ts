import { invoke } from '../platform/commands.ts';

/**
 * The native immersive keyboard hook is one per process, while every watched stream under remote
 * control claims it separately. Claims are merged here and only changes reach the native side,
 * in order. Each stream's immersive choice is remembered for when its card remounts.
 */
/** Whether each watched stream was last left in immersive mode. */
export const persistedImmersiveByPeer = new Map<string, boolean>();
const immersiveHookClaimants = new Map<string, { hoverActive: boolean }>();
let lastImmersiveSync: { enabled: boolean; hoverActive: boolean } | null = null;
let immersiveSyncQueue: Promise<void> = Promise.resolve();

function queueImmersiveHookSync(enabled: boolean, hoverActive: boolean): void {
  immersiveSyncQueue = immersiveSyncQueue
    .then(() => invoke('set_remote_control_immersive', { enabled, hoverActive }))
    .then(() => undefined)
    .catch(() => {});
}

export function updateImmersiveHookClaimant(claimantId: string, live: boolean, hoverActive: boolean): void {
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
