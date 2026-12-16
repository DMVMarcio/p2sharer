import { Channel, invoke } from '@tauri-apps/api/core';

/**
 * Iroh QUIC transport for chat files: hole-punched or relayed, dialed by the sender's
 * endpoint key. The offer travels only inside the sender's signed acceptance.
 */
export interface IrohFileOffer {
  endpointId: string;
  relayUrl: string | null;
  addresses: string[];
  token: string;
}

/** Presence capability advertised by clients that can receive Iroh file streams. */
export const IROH_FILE_CAPABILITY = 'iroh-file-1';

const isNative = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export function irohFileTransportAvailable(): boolean {
  return isNative();
}

export function validIrohFileOffer(value: unknown): value is IrohFileOffer {
  if (!value || typeof value !== 'object') return false;
  const offer = value as IrohFileOffer;
  return (
    typeof offer.endpointId === 'string' &&
    /^[a-z0-9]{32,80}$/i.test(offer.endpointId) &&
    (offer.relayUrl === null ||
      (typeof offer.relayUrl === 'string' && offer.relayUrl.length <= 256 && offer.relayUrl.startsWith('https://'))) &&
    Array.isArray(offer.addresses) &&
    offer.addresses.length <= 8 &&
    offer.addresses.every((address) => typeof address === 'string' && address.length <= 64) &&
    (offer.relayUrl !== null || offer.addresses.length > 0) &&
    typeof offer.token === 'string' &&
    /^[a-f0-9]{64}$/.test(offer.token)
  );
}

/** Fields bound into the sender's signed acceptance. */
export function irohFileSignature(offer: IrohFileOffer): unknown {
  return ['iroh', offer.endpointId, offer.relayUrl, offer.addresses, offer.token];
}

/** Starts the endpoint before it is needed, so consent is not followed by its setup time. */
export function warmIrohFiles(): void {
  if (isNative()) void invoke('warm_iroh_chat_files').catch(() => {});
}

export function offerIrohFile(id: string, sourceId: string, size: number): Promise<IrohFileOffer> {
  return invoke('offer_iroh_chat_file', { id, sourceId, size });
}

export function receiveIrohFile(
  id: string,
  offer: IrohFileOffer,
  size: number,
  onProgress: (bytes: number) => void,
): Promise<{ bytes: number; error: string | null }> {
  const progress = new Channel<number>();
  progress.onmessage = onProgress;
  return invoke('receive_iroh_chat_file', { id, offer, size, progress });
}

export function cancelIrohFile(id: string): Promise<void> {
  if (!isNative()) return Promise.resolve();
  return invoke('cancel_iroh_chat_file', { id });
}
