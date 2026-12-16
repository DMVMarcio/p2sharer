import { browserRecord, browserRecordKeys } from '../../platform/web_storage.ts';
import type { RoomBannerDescriptor } from './room_authority.ts';
import type { RoomBannerImage } from './room_banner_image.ts';

const KEY_PREFIX = 'room-banner:';

interface RoomBannerEntry {
  /** The room's own banner, chosen by its host. */
  shared?: RoomBannerImage;
  /** Proof of the host's choice; absent while a local change still has to be signed. */
  descriptor?: RoomBannerDescriptor;
  /** The host changed the banner here and the room has not published it yet. */
  unpublished?: boolean;
  /** This person's own choice, which always wins over the room's banner. */
  override?: RoomBannerImage | 'none';
}

export interface RoomBannerView {
  /** What this person sees on the room card. */
  url?: string;
  sharedUrl?: string;
  overridden: boolean;
}

const storageAvailable = (): boolean => typeof indexedDB !== 'undefined';

/** Newer epochs win, then newer revisions of the same epoch. */
export function newerBanner(left: RoomBannerDescriptor, right: RoomBannerDescriptor | undefined): boolean {
  if (!right) return true;
  return left.epoch !== right.epoch ? left.epoch > right.epoch : left.revision > right.revision;
}

/**
 * Room banners kept on this device, apart from the encrypted room records so listing rooms
 * never has to read image bytes. Each room loads once, on demand.
 */
export class RoomBanners {
  private readonly entries = new Map<string, RoomBannerEntry>();
  private readonly loads = new Map<string, Promise<void>>();
  private readonly urls = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = (): number => this.revision;

  ready(roomId: string): Promise<void> {
    let load = this.loads.get(roomId);
    if (!load) {
      load = this.load(roomId);
      this.loads.set(roomId, load);
    }
    return load;
  }

  private async load(roomId: string): Promise<void> {
    if (!storageAvailable()) return;
    try {
      const entry = await browserRecord<RoomBannerEntry>(KEY_PREFIX + roomId);
      if (entry) {
        this.entries.set(roomId, entry);
        this.notify();
      }
    } catch (error) {
      console.warn('[Rooms] Could not load a room banner:', error);
    }
  }

  view(roomId: string): RoomBannerView {
    const entry = this.entries.get(roomId);
    const sharedUrl = this.url(entry?.shared);
    const override = entry?.override;
    if (!override) return { url: sharedUrl, sharedUrl, overridden: false };
    return { url: override === 'none' ? undefined : this.url(override), sharedUrl, overridden: true };
  }

  shared(roomId: string): Pick<RoomBannerEntry, 'shared' | 'descriptor' | 'unpublished'> {
    return this.entries.get(roomId) ?? {};
  }

  /** The host's choice. It also clears a local override, so the host sees what members get. */
  async setShared(roomId: string, image: RoomBannerImage | null): Promise<void> {
    await this.ready(roomId);
    const descriptor = this.entries.get(roomId)?.descriptor;
    await this.store(roomId, { shared: image ?? undefined, descriptor, unpublished: true });
  }

  /** Records the signature for exactly the image that was signed. */
  async markPublished(roomId: string, descriptor: RoomBannerDescriptor): Promise<void> {
    const entry = this.entries.get(roomId) ?? {};
    if ((entry.shared?.hash ?? '') !== descriptor.hash) return;
    await this.store(roomId, { ...entry, descriptor, unpublished: false });
  }

  /** A verified banner from the room. The local override is never touched. */
  async receive(roomId: string, descriptor: RoomBannerDescriptor, image: RoomBannerImage | undefined): Promise<void> {
    await this.ready(roomId);
    const override = this.entries.get(roomId)?.override;
    await this.store(roomId, { shared: image, descriptor, override });
  }

  /** This person's choice: an image, no banner, or `undefined` to follow the room again. */
  async setOverride(roomId: string, override: RoomBannerImage | 'none' | undefined): Promise<void> {
    await this.ready(roomId);
    await this.store(roomId, { ...this.entries.get(roomId), override });
  }

  /** Drops banners of rooms that no longer exist on this device. */
  async prune(roomIds: string[]): Promise<void> {
    if (!storageAvailable()) return;
    const known = new Set(roomIds.map((id) => KEY_PREFIX + id));
    for (const key of await browserRecordKeys(KEY_PREFIX)) {
      if (!known.has(key)) await browserRecord(key, () => undefined);
    }
  }

  private async store(roomId: string, entry: RoomBannerEntry): Promise<void> {
    this.entries.set(roomId, entry);
    this.releaseUnusedUrls();
    this.notify();
    if (storageAvailable()) await browserRecord<RoomBannerEntry>(KEY_PREFIX + roomId, () => entry);
  }

  private url(image: RoomBannerImage | undefined): string | undefined {
    if (!image || typeof URL.createObjectURL !== 'function') return undefined;
    let url = this.urls.get(image.hash);
    if (!url) {
      url = URL.createObjectURL(new Blob([image.bytes as BlobPart], { type: 'image/jpeg' }));
      this.urls.set(image.hash, url);
    }
    return url;
  }

  private releaseUnusedUrls(): void {
    const used = new Set<string>();
    for (const { shared, override } of this.entries.values()) {
      if (shared) used.add(shared.hash);
      if (override && override !== 'none') used.add(override.hash);
    }
    for (const [hash, url] of this.urls) {
      if (used.has(hash)) continue;
      URL.revokeObjectURL(url);
      this.urls.delete(hash);
    }
  }

  private notify(): void {
    this.revision += 1;
    this.listeners.forEach((listener) => listener());
  }
}

export const roomBanners = new RoomBanners();
