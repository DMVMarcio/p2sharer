/**
 * Explicit lifecycle of a remote participant, derived from the room's existing sources
 * of truth (peer tracker, Trystero transport, pinned identity keys, admission and
 * presence). Stages are ordered: a peer normally advances one step at a time, and a
 * peer that stops advancing points at the subsystem to inspect.
 */
export const PEER_STAGES = ['rumored', 'connecting', 'connected', 'identified', 'admitted', 'present'] as const;
export type PeerStage = (typeof PEER_STAGES)[number];

export type PeerTransportState = 'none' | 'connecting' | 'connected' | 'disconnected' | 'failed';

export interface PeerLifecycleInputs {
  /** Known only through peer exchange from another participant. */
  rumored: boolean;
  transport: PeerTransportState;
  /** Authenticated rooms require a pinned identity key and admission before presence. */
  authenticatedRoom: boolean;
  identified: boolean;
  admitted: boolean;
  /** The peer announced its presence (name) on its current direct edge. */
  announced: boolean;
}

export interface PeerLifecycleState {
  stage: PeerStage;
  /** The direct edge lost connectivity; the stage reached before is kept. */
  degraded: boolean;
}

export function derivePeerLifecycle(inputs: PeerLifecycleInputs): PeerLifecycleState | null {
  const degraded = inputs.transport === 'disconnected' || inputs.transport === 'failed';
  if (inputs.transport === 'none') return inputs.rumored ? { stage: 'rumored', degraded: false } : null;
  if (inputs.transport === 'connecting') return { stage: 'connecting', degraded: false };
  let stage: PeerStage;
  if (!inputs.authenticatedRoom) stage = inputs.announced ? 'present' : 'connected';
  else if (!inputs.identified) stage = 'connected';
  else if (!inputs.admitted) stage = 'identified';
  else stage = inputs.announced ? 'present' : 'admitted';
  return { stage, degraded };
}

export interface PeerLifecycleTransition {
  peerId: string;
  from: PeerLifecycleState | null;
  to: PeerLifecycleState | null;
  /** Milliseconds spent in the previous state. */
  elapsedMs: number;
}

export interface StuckPeer {
  peerId: string;
  state: PeerLifecycleState;
  sinceMs: number;
}

/** Records lifecycle transitions and reports peers that stay short of presence. */
export class PeerLifecycleTracker {
  private states = new Map<string, { state: PeerLifecycleState; since: number; reportedStuck: boolean }>();

  /** Applies the latest derived state; returns the transition when it changed. */
  observe(peerId: string, state: PeerLifecycleState | null, now: number): PeerLifecycleTransition | null {
    const previous = this.states.get(peerId);
    if (previous && state && previous.state.stage === state.stage && previous.state.degraded === state.degraded) {
      return null;
    }
    if (!previous && !state) return null;
    if (state) this.states.set(peerId, { state, since: now, reportedStuck: false });
    else this.states.delete(peerId);
    return { peerId, from: previous?.state ?? null, to: state, elapsedMs: previous ? now - previous.since : 0 };
  }

  /**
   * Peers on a live direct edge that have not reached presence after `thresholdMs`.
   * Each stuck state is reported once until the peer changes state again.
   */
  takeStuck(now: number, thresholdMs: number): StuckPeer[] {
    const stuck: StuckPeer[] = [];
    for (const [peerId, entry] of this.states) {
      const { stage, degraded } = entry.state;
      const waiting = stage !== 'present' && stage !== 'rumored' && !degraded;
      if (!waiting || entry.reportedStuck || now - entry.since < thresholdMs) continue;
      entry.reportedStuck = true;
      stuck.push({ peerId, state: entry.state, sinceMs: now - entry.since });
    }
    return stuck;
  }

  knownPeers(): string[] {
    return [...this.states.keys()];
  }

  snapshot(now: number): Array<{ peerId: string; stage: PeerStage; degraded: boolean; forMs: number }> {
    return [...this.states].map(([peerId, entry]) => ({
      peerId,
      stage: entry.state.stage,
      degraded: entry.state.degraded,
      forMs: now - entry.since,
    }));
  }

  clear(): void {
    this.states.clear();
  }
}
