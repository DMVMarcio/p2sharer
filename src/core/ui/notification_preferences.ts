const STORAGE_KEY = 'p2sharer_windows_notifications';

/** Windows notifications for room activity are on unless the user turned them off. */
export function windowsNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function saveWindowsNotifications(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(enabled));
  } catch {
    /* The default applies when storage is unavailable. */
  }
}
