// Keep each signed data-channel message below 16 KiB, including its bounded header.
export const CHAT_FILE_CHUNK_BYTES = 15 * 1024;
// Amortize native IPC and file opens without increasing SCTP message sizes.
// Must stay below the native chat_files.rs 256 KiB command limit.
export const CHAT_FILE_IO_BATCH_BYTES = 16 * CHAT_FILE_CHUNK_BYTES;
export const MAX_IMAGE_PREVIEW_BYTES = 16 * 1024 * 1024;
export const CHAT_FILE_IN_FLIGHT_CHUNKS = 192;
/**
 * Offers from this size up may omit the SHA-256, because computing it reads the whole file.
 * Mirrors the native `HASH_OPTIONAL_BYTES`; smaller offers without a hash are rejected.
 */
export const CHAT_FILE_HASH_OPTIONAL_BYTES = 2 * 1024 * 1024 * 1024;

/** Accepts a SHA-256 digest, or an empty string for an offer large enough to skip it. */
export function validChatFileHash(hash: unknown, size: number): hash is string {
  return (
    typeof hash === 'string' && (/^[0-9a-f]{64}$/.test(hash) || (hash === '' && size >= CHAT_FILE_HASH_OPTIONAL_BYTES))
  );
}
