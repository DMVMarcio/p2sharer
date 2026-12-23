import type { AppWireEvent } from '../../../apps/types.ts';

/** Desktop-only apps connect computers directly, which workspace rooms never allow. */
export function availableAppKinds(
  enabled: readonly string[],
  apps: ReadonlyArray<{ kind: string; desktopOnly?: boolean }>,
): string[] {
  return apps.filter((app) => enabled.includes(app.kind) && !app.desktopOnly).map((app) => app.kind);
}

/** Drops apps this room does not offer, whoever announced them. */
export function withoutUnavailableApps(event: unknown, kinds: readonly string[]): unknown {
  if (!event || typeof event !== 'object') return null;
  const data = event as AppWireEvent;
  if (data.kind === 'start') return kinds.includes(data.instance?.kind) ? data : null;
  if (data.kind === 'sync' && Array.isArray(data.instances))
    return { ...data, instances: data.instances.filter((instance) => kinds.includes(instance?.kind)) };
  return data;
}
