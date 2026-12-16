import type { FileProgress, FileSession } from './chat_file_transfer_types.ts';

interface Entry {
  startedAt: number;
  activeAt?: number;
  firstByteAt?: number;
  route: string;
}

/**
 * Writes one line per finished transfer to the session log: how long it waited, how long
 * until the first byte, the route and the average speed. File names are left out.
 */
export class FileTransferLog {
  private entries = new Map<string, Entry>();

  /** Starts timing; the receiver counts from its request and the sender from its consent. */
  public begin(requestId: string): void {
    this.entries.set(requestId, { startedAt: performance.now(), route: 'webrtc' });
  }

  public track(progress: FileProgress, session?: FileSession): void {
    const entry = this.entries.get(progress.requestId);
    if (!entry) return;
    const now = performance.now();
    if (session) entry.route = session.direct ? (session.nativeTransport ?? 'native') : 'webrtc';
    if (progress.status === 'pending') return;
    if (progress.status === 'active') {
      entry.activeAt ??= now;
      if (progress.bytes > 0) entry.firstByteAt ??= now;
      return;
    }
    this.entries.delete(progress.requestId);
    const span = (from?: number, to?: number) =>
      from === undefined || to === undefined ? undefined : Math.round(to - from);
    const seconds = entry.firstByteAt === undefined ? 0 : (now - entry.firstByteAt) / 1000;
    console.info(`[Files] Transfer ${progress.status}`, {
      direction: progress.direction,
      route: entry.route,
      bytes: progress.bytes,
      total: progress.total,
      untilAcceptedMs: span(entry.startedAt, entry.activeAt),
      untilFirstByteMs: span(entry.activeAt, entry.firstByteAt),
      transferMs: span(entry.firstByteAt, now),
      averageMbps: seconds > 0 ? Math.round((progress.bytes * 8) / seconds / 1e6) : undefined,
    });
  }
}
