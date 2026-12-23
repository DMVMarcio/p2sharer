export const BUSINESS_ROOM_APP_TOPIC = 'room-app';

const HEADER_BYTES = 8;
// Reliable data packets must stay under 15 KB to cross every network unfragmented.
const CHUNK_BYTES = 14_000;
const MAX_CHUNKS = 2_400;

type Publish = (packet: Uint8Array, target?: string) => Promise<void>;

interface Assembly {
  id: number;
  total: number;
  parts: Uint8Array[];
}

/**
 * Carries Room App events of any size over the media server's data channel.
 * Every Business client must speak this format. Packet: message id (uint32), chunk index (uint16), chunk count (uint16), then UTF-8 JSON bytes.
 */
export class BusinessRoomAppChannel {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private readonly assemblies = new Map<string, Assembly>();
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  private readonly publish: Publish;

  constructor(publish: Publish) {
    this.publish = publish;
  }

  /** Messages leave strictly one after the other, so a receiver never sees two interleaved. */
  send(event: unknown, target?: string): Promise<void> {
    const body = this.encoder.encode(JSON.stringify(event));
    const total = Math.max(1, Math.ceil(body.length / CHUNK_BYTES));
    if (total > MAX_CHUNKS) return Promise.reject(new Error('Room app event is too large'));
    const id = this.nextId;
    this.nextId = (this.nextId + 1) >>> 0;
    const sent = this.queue.then(async () => {
      for (let index = 0; index < total; index++) {
        const chunk = body.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES);
        const packet = new Uint8Array(HEADER_BYTES + chunk.length);
        const header = new DataView(packet.buffer);
        header.setUint32(0, id);
        header.setUint16(4, index);
        header.setUint16(6, total);
        packet.set(chunk, HEADER_BYTES);
        await this.publish(packet, target);
      }
    });
    this.queue = sent.catch(() => {});
    return sent;
  }

  /** Returns the event once its last chunk arrives; incomplete or malformed messages are dropped. */
  receive(packet: Uint8Array, sender: string): unknown {
    if (packet.length < HEADER_BYTES) return undefined;
    const header = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const id = header.getUint32(0);
    const index = header.getUint16(4);
    const total = header.getUint16(6);
    if (total < 1 || total > MAX_CHUNKS || index >= total) return undefined;

    let assembly = this.assemblies.get(sender);
    if (index === 0) {
      assembly = { id, total, parts: [] };
      this.assemblies.set(sender, assembly);
    }
    if (!assembly || assembly.id !== id || assembly.total !== total || assembly.parts.length !== index) {
      this.assemblies.delete(sender);
      return undefined;
    }
    assembly.parts.push(packet.subarray(HEADER_BYTES));
    if (assembly.parts.length < total) return undefined;
    this.assemblies.delete(sender);

    const body = new Uint8Array(assembly.parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of assembly.parts) {
      body.set(part, offset);
      offset += part.length;
    }
    try {
      return JSON.parse(this.decoder.decode(body));
    } catch {
      return undefined;
    }
  }

  forget(sender: string): void {
    this.assemblies.delete(sender);
  }
}
