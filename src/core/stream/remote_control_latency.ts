/** How far, as a fraction of the screen, the returned cursor may land from the requested point. */
const MATCH_DISTANCE = 0.0015;
const MAX_PENDING_MS = 2000;
const MAX_PENDING = 240;
const MAX_SAMPLES = 600;

export interface EchoSummary {
  samples: number;
  medianMs: number;
  p95Ms: number;
}

/**
 * Measures how long a pointer move takes to reach the host, be applied and come back as the
 * host's cursor position. It matches positions already exchanged, so it needs nothing from the
 * other side and works with older versions.
 */
export class InputEchoMeter {
  private pending: Array<{ x: number; y: number; at: number }> = [];
  private samples: number[] = [];
  private lastEcho: { x: number; y: number } | null = null;

  public sent(x: number, y: number, now: number): void {
    this.pending.push({ x, y, at: now });
    if (this.pending.length > MAX_PENDING) this.pending.shift();
  }

  public echoed(x: number, y: number, now: number): void {
    // The host repeats its position while the cursor rests; only a new position answers a move.
    if (this.lastEcho?.x === x && this.lastEcho.y === y) return;
    this.lastEcho = { x, y };
    this.pending = this.pending.filter((move) => now - move.at <= MAX_PENDING_MS);
    let best = -1;
    let bestDistance = MATCH_DISTANCE;
    this.pending.forEach((move, index) => {
      const distance = Math.hypot(move.x - x, move.y - y);
      if (distance < bestDistance) {
        best = index;
        bestDistance = distance;
      }
    });
    if (best < 0) return;
    this.samples.push(now - this.pending[best].at);
    if (this.samples.length > MAX_SAMPLES) this.samples.shift();
    // The host skips superseded moves, so anything older than this one gets no answer.
    this.pending.splice(0, best + 1);
  }

  /** Returns the samples gathered since the last call, or null when there were none. */
  public take(): EchoSummary | null {
    if (this.samples.length === 0) return null;
    const sorted = this.samples.sort((a, b) => a - b);
    this.samples = [];
    const at = (fraction: number) =>
      Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]);
    return { samples: sorted.length, medianMs: at(0.5), p95Ms: at(0.95) };
  }
}
