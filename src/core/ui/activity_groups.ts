/** Room activity that can interrupt the user, grouped so bursts become a single notice. */
export type ActivityKind = 'message' | 'join' | 'leave' | 'stream';

export interface ActivityPerson {
  id: string;
  name: string;
  /** Avatar background for people without a profile of their own. */
  color?: string;
}

export interface ActivityGroup {
  key: string;
  kind: ActivityKind;
  /** People in order of arrival; messages and transmissions always have exactly one. */
  people: ActivityPerson[];
  /** Messages received, or people involved. */
  count: number;
  /** Content of the latest message. */
  preview: string;
}

/** What taking a person out of a group left behind. */
export type ActivityRemoval = { emptied: string } | { reduced: ActivityGroup };

export interface ActivityGroupChange {
  group: ActivityGroup;
  /** The opposite notice this person was in: arriving undoes a departure, and the reverse. */
  opposite: ActivityRemoval | null;
}

const KEY_PREFIX = 'activity:';

/** Messages and transmissions group by author; arrivals and departures by kind. */
export function activityKey(kind: ActivityKind, personId = ''): string {
  return `${KEY_PREFIX}${kind}${kind === 'message' || kind === 'stream' ? `:${personId}` : ''}`;
}

/**
 * Open notices of one channel. The channel decides when a notice is over (seen, expired or
 * dismissed) and calls `end`, so the next activity starts a new count.
 */
export class ActivityGroups {
  private readonly groups = new Map<string, ActivityGroup>();

  public add(kind: ActivityKind, person: ActivityPerson, preview = ''): ActivityGroupChange {
    const key = activityKey(kind, person.id);
    const opposite =
      kind === 'join' ? this.remove('leave', person.id) : kind === 'leave' ? this.remove('join', person.id) : null;
    const open = this.groups.get(key);
    const people = [...(open?.people.filter((entry) => entry.id !== person.id) ?? []), person];
    const count = kind === 'message' ? (open?.count ?? 0) + 1 : people.length;
    const group: ActivityGroup = { key, kind, people, count, preview };
    this.groups.set(key, group);
    return { group, opposite };
  }

  /** Takes one person out of a group; null when they were not in it. */
  public remove(kind: ActivityKind, personId: string): ActivityRemoval | null {
    const key = activityKey(kind, personId);
    const open = this.groups.get(key);
    if (!open?.people.some((entry) => entry.id === personId)) return null;
    const people = open.people.filter((entry) => entry.id !== personId);
    if (people.length === 0) {
      this.groups.delete(key);
      return { emptied: key };
    }
    const reduced = { ...open, people, count: people.length };
    this.groups.set(key, reduced);
    return { reduced };
  }

  public get(key: string): ActivityGroup | undefined {
    return this.groups.get(key);
  }

  public keys(kind: ActivityKind): string[] {
    return [...this.groups.values()].filter((group) => group.kind === kind).map((group) => group.key);
  }

  public end(key: string): void {
    this.groups.delete(key);
  }

  public clear(): void {
    this.groups.clear();
  }
}
