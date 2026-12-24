/** Native capture accepts executable names with or without their extension. */
export const DEFAULT_AUDIO_EXCLUSIONS = ['p2sharer', 'p2sharer.exe'] as const;
export const DEFAULT_AUDIO_SUB_EXCLUSIONS = ['discord:voice_audio'] as const;
export type AudioCaptureChoice = 'full' | 'exclude' | 'include' | 'none';
/** Executable identity, shared with `app_key` in `audio_routing.rs`. Discord release channels are one app. */
export function audioProcessKey(name: string): string {
  const key = name
    .toLowerCase()
    .trim()
    .replace(/\.exe$/, '');
  return /^discord(ptb|canary|development)$/.test(key) ? 'discord' : key;
}

/** App a saved `app:rule` key belongs to. */
export function audioSubKeyApp(key: string): string {
  return audioProcessKey(key.split(':')[0]);
}

/**
 * Whether a saved voice or media rule must mute the whole app because an update turned it into a
 * single process. Mirrors `ProcessTable::select` in `audio_routing.rs`.
 */
export function audioRuleCoversApp(
  appName: string,
  roles: Array<string | undefined>,
  keys: ReadonlySet<string>,
): boolean {
  if (roles.some((role) => role && ['voice_audio', 'chat_media', 'gpu', 'utility'].includes(role))) return false;
  const app = audioProcessKey(appName);
  return keys.has(`${app}:voice_audio`) || keys.has(`${app}:chat_media`);
}

/** Saved apps that are not running, so a leftover rule stays visible and removable. */
export function closedAudioApps(
  names: Iterable<string>,
  subKeys: Iterable<string>,
  runningApps: ReadonlySet<string>,
): string[] {
  const defaults = new Set<string>(DEFAULT_AUDIO_SUB_EXCLUSIONS);
  const saved = [
    ...Array.from(names, audioProcessKey),
    ...Array.from(subKeys)
      .filter((key) => !defaults.has(key))
      .map(audioSubKeyApp),
  ];
  return [...new Set(saved)].filter((app) => app && app !== 'p2sharer' && !runningApps.has(app)).sort();
}

export function audioSubProcessKey(
  appName: string,
  sub: { stable_id?: string; window_title?: string; is_root?: boolean; pid: number },
): string {
  const appKey = audioProcessKey(appName);
  if (sub.stable_id) {
    return `${appKey}:${sub.stable_id}`;
  }
  if (sub.is_root) {
    return `${appKey}:main`;
  }
  if (sub.window_title && sub.window_title.trim()) {
    return `${appKey}:title:${sub.window_title.trim().toLowerCase()}`;
  }
  return `${appKey}:pid:${sub.pid}`;
}

/** Presentation labels never change the executable identity used for filtering. */
export function audioProcessLabels(name: string, windowTitle?: string) {
  const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
  const executable = name.trim();
  return {
    title: capitalize(windowTitle?.trim() || executable.replace(/\.exe$/i, '')),
    executable: capitalize(executable),
  };
}
