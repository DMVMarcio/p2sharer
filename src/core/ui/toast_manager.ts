export type ToastType = 'info' | 'success' | 'warning' | 'error';
export interface ToastAction {
  label: string;
  onAction: () => void | Promise<void>;
}
/** Someone a toast is about; shown with their profile image. */
export interface ToastPerson {
  id: string;
  name: string;
  color?: string;
}
export interface ToastShowOptions {
  action?: ToastAction;
  dedupeKey?: string;
  title?: string;
  person?: ToastPerson;
}
export interface ToastItem {
  id: string;
  message: string;
  type: ToastType;
  durationMs: number;
  paused: boolean;
  /** Changes whenever the countdown starts over, so its progress bar can restart too. */
  cycle: number;
  action?: ToastAction;
  dedupeKey?: string;
  title?: string;
  person?: ToastPerson;
}
type ToastListener = (toasts: ToastItem[]) => void;
interface ToastClock {
  timer?: ReturnType<typeof setTimeout>;
  deadline: number;
  remaining: number;
}

/** Toasts kept while held; older ones give way so a long absence does not fill the screen. */
const MAX_HELD_TOASTS = 6;

export class ToastManager {
  private toasts: ToastItem[] = [];
  private listeners = new Set<ToastListener>();
  private clocks = new Map<string, ToastClock>();
  private nextId = 0;
  private held = false;

  subscribe(listener: ToastListener): () => void {
    this.listeners.add(listener);
    listener([...this.toasts]);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener([...this.toasts]));
  }

  show(message: string, durationMs = 3500, type: ToastType = 'info', options?: ToastShowOptions): void {
    const existing = options?.dedupeKey
      ? this.toasts.find((toast) => toast.dedupeKey === options.dedupeKey)
      : undefined;
    const item: ToastItem = {
      id: existing?.id ?? `toast_${++this.nextId}`,
      message,
      type,
      durationMs: Math.max(1, durationMs),
      paused: this.held,
      cycle: (existing?.cycle ?? 0) + 1,
      action: options?.action,
      dedupeKey: options?.dedupeKey,
      title: options?.title,
      person: options?.person,
    };
    this.toasts = existing ? this.toasts.map((toast) => (toast.id === item.id ? item : toast)) : [...this.toasts, item];
    this.startClock(item);
    while (this.held && this.toasts.length > MAX_HELD_TOASTS) this.discard(this.toasts[0].id);
    this.notify();
  }

  /**
   * Freezes every countdown while nobody can see the toasts (minimized window). Releasing
   * gives each one its full time, since it was not on screen until then.
   */
  setHeld(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    this.toasts = this.toasts.map((toast) => {
      if (held) {
        this.stopClock(toast.id);
        return { ...toast, paused: true };
      }
      const restarted = { ...toast, paused: false, cycle: toast.cycle + 1 };
      this.startClock(restarted);
      return restarted;
    });
    this.notify();
  }

  pause(id: string): void {
    const item = this.toasts.find((toast) => toast.id === id);
    if (!item || item.paused) return;
    this.stopClock(id);
    this.toasts = this.toasts.map((toast) => (toast.id === id ? { ...toast, paused: true } : toast));
    this.notify();
  }

  resume(id: string): void {
    const item = this.toasts.find((toast) => toast.id === id);
    const clock = this.clocks.get(id);
    if (this.held || !item?.paused || !clock) return;
    clock.deadline = Date.now() + clock.remaining;
    clock.timer = setTimeout(() => this.remove(id), clock.remaining);
    this.toasts = this.toasts.map((toast) => (toast.id === id ? { ...toast, paused: false } : toast));
    this.notify();
  }

  remove(id: string): void {
    if (this.discard(id)) this.notify();
  }

  /** Whether the toast identified by a dedupe key is still on screen (or held). */
  has(dedupeKey: string): boolean {
    return this.toasts.some((toast) => toast.dedupeKey === dedupeKey);
  }

  removeByKey(dedupeKey: string): void {
    const item = this.toasts.find((toast) => toast.dedupeKey === dedupeKey);
    if (item) this.remove(item.id);
  }

  private startClock(item: ToastItem): void {
    clearTimeout(this.clocks.get(item.id)?.timer);
    this.clocks.set(item.id, {
      timer: this.held ? undefined : setTimeout(() => this.remove(item.id), item.durationMs),
      deadline: Date.now() + item.durationMs,
      remaining: item.durationMs,
    });
  }

  private stopClock(id: string): void {
    const clock = this.clocks.get(id);
    if (!clock) return;
    clearTimeout(clock.timer);
    clock.remaining = Math.max(1, clock.deadline - Date.now());
  }

  private discard(id: string): boolean {
    const clock = this.clocks.get(id);
    if (!clock) return false;
    clearTimeout(clock.timer);
    this.clocks.delete(id);
    this.toasts = this.toasts.filter((toast) => toast.id !== id);
    return true;
  }
}
