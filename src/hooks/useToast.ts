import { useState, useEffect } from 'react';
import { ToastManager, type ToastItem, type ToastShowOptions, type ToastType } from '../core/ui/toast_manager.ts';
export type { ToastAction, ToastItem, ToastShowOptions, ToastType } from '../core/ui/toast_manager.ts';
export const toastManager = new ToastManager();
export function showToast(
  message: string,
  durationMs = 3500,
  type: ToastType = 'info',
  options?: ToastShowOptions,
): void {
  toastManager.show(message, durationMs, type, options);
}
/** Keeps toasts waiting while the main window is minimized, the only state that hides its page. */
export function useToastHold(): void {
  useEffect(() => {
    const sync = () => toastManager.setHeld(document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      toastManager.setHeld(false);
    };
  }, []);
}
export function useToast() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  useEffect(() => toastManager.subscribe(setToasts), []);
  return { toasts, showToast, removeToast: (id: string) => toastManager.remove(id) };
}
