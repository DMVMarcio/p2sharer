import { Channel } from '@tauri-apps/api/core';
import { invoke } from '../../platform/commands.ts';

const isNative = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

// A cancellation still in flight must not stop the hash started right after it.
let cancelling: Promise<unknown> = Promise.resolve();

/** Computes a selected file's SHA-256 once, reporting the bytes read so far. */
export async function hashChatFile(
  id: string,
  onProgress: (bytes: number) => void,
  signal: AbortSignal,
): Promise<string> {
  if (!isNative()) {
    const { hashBrowserFile } = await import('../../platform/web_files.ts');
    return hashBrowserFile(id, signal, onProgress);
  }
  await cancelling;
  signal.throwIfAborted();
  const progress = new Channel<number>();
  progress.onmessage = onProgress;
  const cancel = () => {
    cancelling = invoke('cancel_chat_file_hash', { id }).catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await invoke<string>('hash_chat_file', { id, progress });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
