import { decodeFileBase64, encodeFileBase64 } from '../core/chat/chat_file_wire.ts';
import { validProfileHash } from '../core/profile/profile_image.ts';
import type { RoomAuthority, RoomBannerDescriptor } from '../core/room/room_authority.ts';
import { ROOM_BANNER_MAX_BYTES, validRoomBanner, type RoomBannerImage } from '../core/room/room_banner_image.ts';
import { newerBanner, roomBanners, type RoomBanners } from '../core/room/room_banners.ts';

/** Bytes per packet, divisible by three so each base64 chunk decodes on its own. */
const CHUNK_BYTES = 24 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const RETRY_MS = 5_000;
const MAX_OFFER_RETRIES = 12;

export interface RoomBannerSyncHost {
  readonly roomId: string;
  readonly authority: RoomAuthority | null;
  /** Whether room content may flow with this peer right now. */
  allowed(peerId: string): boolean;
  targets(): string[];
  send(packet: unknown, peerId: string): Promise<unknown> | unknown;
}

interface Download {
  descriptor: RoomBannerDescriptor;
  peerId: string;
  parts: Uint8Array[];
  received: number;
  until: number;
}

function validDescriptor(value: unknown, roomId: string): value is RoomBannerDescriptor {
  if (!value || typeof value !== 'object') return false;
  const { hash, size, epoch, revision, signature, roomId: id } = value as RoomBannerDescriptor;
  return (
    id === roomId &&
    Number.isSafeInteger(epoch) &&
    epoch >= 0 &&
    Number.isSafeInteger(revision) &&
    revision > 0 &&
    typeof signature === 'string' &&
    Number.isSafeInteger(size) &&
    (hash === '' ? size === 0 : validProfileHash(hash) && size > 0 && size <= ROOM_BANNER_MAX_BYTES)
  );
}

/**
 * Keeps the host's banner in step across the room. Members announce the signed descriptor
 * only; the image travels once, to those who lack it, from any member who already has it.
 */
export class RoomBannerSync {
  private readonly host: RoomBannerSyncHost;
  private readonly banners: RoomBanners;
  private download: Download | null = null;
  /** Latest offer of each peer still to be resolved: unverifiable yet, or waiting for a slot. */
  private readonly waiting = new Map<string, { descriptor: RoomBannerDescriptor; attempts: number }>();
  private readonly sending = new Set<string>();
  private publishing: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly timer = setInterval(() => void this.retryWaiting(), RETRY_MS);

  constructor(host: RoomBannerSyncHost, banners: RoomBanners = roomBanners) {
    this.host = host;
    this.banners = banners;
    // Node regression runners should not remain alive for browser housekeeping.
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  /** Publishes the host's own change and tells everyone about it. */
  async publish(): Promise<void> {
    await this.sign();
    await this.offerToAll();
  }

  async announce(peerId: string): Promise<void> {
    await this.sign();
    const { descriptor } = this.banners.shared(this.host.roomId);
    if (descriptor && !this.closed && this.host.allowed(peerId))
      await this.host.send({ kind: 'offer', descriptor }, peerId);
  }

  /** Signs a pending choice, and renews a banner inherited from a previous host. */
  private sign(): Promise<void> {
    const next = this.publishing.then(async () => {
      const { roomId, authority } = this.host;
      await this.banners.ready(roomId);
      if (this.closed || !authority?.isLocalHost()) return;
      const { shared, descriptor, unpublished } = this.banners.shared(roomId);
      const inherited = descriptor !== undefined && descriptor.epoch < authority.epoch;
      if (!unpublished && !inherited) return;
      const signed = await authority.signBanner(shared?.hash ?? '', shared?.bytes.length ?? 0, descriptor?.revision);
      await this.banners.markPublished(roomId, signed);
    });
    this.publishing = next.catch((error) => console.warn('[Rooms] Could not publish the room banner:', error));
    return this.publishing;
  }

  private async offerToAll(except?: string): Promise<void> {
    const { descriptor } = this.banners.shared(this.host.roomId);
    if (!descriptor || this.closed) return;
    await Promise.allSettled(
      this.host
        .targets()
        .filter((peerId) => peerId !== except)
        .map(async (peerId) => this.host.send({ kind: 'offer', descriptor }, peerId)),
    );
  }

  async receive(packet: unknown, peerId: string): Promise<void> {
    if (this.closed || !this.host.allowed(peerId) || !packet || typeof packet !== 'object') return;
    const data = packet as Record<string, unknown>;
    if (data.kind === 'offer' && validDescriptor(data.descriptor, this.host.roomId)) {
      this.waiting.set(peerId, { descriptor: data.descriptor, attempts: 0 });
      await this.resolveOffer(peerId);
    } else if (data.kind === 'request') await this.sendImage(peerId, data.hash);
    else if (data.kind === 'chunk') await this.receiveChunk(peerId, data);
  }

  private async resolveOffer(peerId: string): Promise<void> {
    const offer = this.waiting.get(peerId);
    if (!offer || !this.host.authority) return;
    const { descriptor } = offer;
    const { roomId } = this.host;
    await this.banners.ready(roomId);
    const known = this.banners.shared(roomId);
    if (!newerBanner(descriptor, known.descriptor)) {
      if (this.waiting.get(peerId) === offer) this.waiting.delete(peerId);
      return;
    }
    // An offer can outrun the ownership transfer that explains its signature.
    if (!(await this.host.authority.verifyBanner(descriptor)) || this.closed) return;
    if (descriptor.hash === '' || known.shared?.hash === descriptor.hash) {
      await this.accept(descriptor, descriptor.hash ? known.shared : undefined, peerId);
      return;
    }
    if (this.download) return;
    this.download = { descriptor, peerId, parts: [], received: 0, until: Date.now() + REQUEST_TIMEOUT_MS };
    await this.host.send({ kind: 'request', hash: descriptor.hash }, peerId);
  }

  private async accept(
    descriptor: RoomBannerDescriptor,
    image: RoomBannerImage | undefined,
    from: string,
  ): Promise<void> {
    // A host mid-change keeps its own choice; publishing it supersedes this revision.
    if (!newerBanner(descriptor, this.banners.shared(this.host.roomId).descriptor)) return;
    if (this.host.authority?.isLocalHost() && this.banners.shared(this.host.roomId).unpublished) return;
    await this.banners.receive(this.host.roomId, descriptor, image);
    for (const [peerId, offer] of this.waiting) {
      if (!newerBanner(offer.descriptor, descriptor)) this.waiting.delete(peerId);
    }
    // Members without a direct edge to the host learn about it from here.
    await this.offerToAll(from);
  }

  private async sendImage(peerId: string, hash: unknown): Promise<void> {
    const image = this.banners.shared(this.host.roomId).shared;
    if (!image || image.hash !== hash || this.sending.has(peerId)) return;
    this.sending.add(peerId);
    try {
      for (let offset = 0, index = 0; offset < image.bytes.length; offset += CHUNK_BYTES, index += 1) {
        if (this.closed || !this.host.allowed(peerId)) return;
        const data = encodeFileBase64(image.bytes.subarray(offset, offset + CHUNK_BYTES));
        await this.host.send({ kind: 'chunk', hash, index, data }, peerId);
      }
    } finally {
      this.sending.delete(peerId);
    }
  }

  private async receiveChunk(peerId: string, packet: Record<string, unknown>): Promise<void> {
    const download = this.download;
    if (!download || download.peerId !== peerId || packet.hash !== download.descriptor.hash) return;
    const { size, hash } = download.descriptor;
    const expected = Math.min(CHUNK_BYTES, size - download.received);
    if (packet.index !== download.parts.length || typeof packet.data !== 'string') return;
    if (packet.data.length !== Math.ceil(expected / 3) * 4) return;
    const part = decodeFileBase64(packet.data);
    if (part.length !== expected) return;
    download.parts.push(part);
    download.received += part.length;
    if (download.received < size) return;
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const piece of download.parts) {
      bytes.set(piece, offset);
      offset += piece.length;
    }
    const valid = await validRoomBanner(bytes, hash);
    if (this.download === download) this.download = null;
    if (valid && !this.closed) await this.accept(download.descriptor, { hash, bytes }, peerId);
    else this.waiting.delete(peerId);
    await this.retryWaiting();
  }

  private async retryWaiting(): Promise<void> {
    if (this.closed) return;
    if (this.download && this.download.until < Date.now()) {
      this.waiting.delete(this.download.peerId);
      this.download = null;
    }
    for (const [peerId, offer] of [...this.waiting]) {
      offer.attempts += 1;
      if (offer.attempts > MAX_OFFER_RETRIES || !this.host.allowed(peerId)) this.waiting.delete(peerId);
      else await this.resolveOffer(peerId).catch(() => {});
    }
  }

  forget(peerId: string): void {
    this.waiting.delete(peerId);
    if (this.download?.peerId !== peerId) return;
    this.download = null;
    void this.retryWaiting();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.waiting.clear();
    this.download = null;
  }
}
