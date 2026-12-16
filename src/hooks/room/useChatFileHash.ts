import { useEffect, useState } from 'react';
import { hashChatFile } from '../../core/chat/chat_file_hash';
import { CHAT_FILE_HASH_OPTIONAL_BYTES } from '../../core/chat/chat_file_limits';

interface HashableFile {
  id: string;
  size: number;
  hash: string;
  loading?: boolean;
}

/** Hashes the file being offered in the background, or not at all if the author skips it. */
export function useChatFileHash(file: HashableFile) {
  const [computed, setComputed] = useState('');
  const [hashedBytes, setHashedBytes] = useState(0);
  const [skipped, setSkipped] = useState(false);
  const [failed, setFailed] = useState(false);
  const hash = file.hash || computed;
  const waiting = !file.loading && !hash && !skipped;

  useEffect(() => {
    if (!waiting) return;
    const controller = new AbortController();
    const { signal } = controller;
    setHashedBytes(0);
    setFailed(false);
    hashChatFile(
      file.id,
      (bytes) => {
        if (!signal.aborted) setHashedBytes(bytes);
      },
      signal,
    )
      .then((value) => {
        if (!signal.aborted) setComputed(value);
      })
      .catch((error) => {
        if (signal.aborted) return;
        console.warn('[Files] Could not hash the selected file:', error);
        setFailed(true);
      });
    return () => controller.abort();
  }, [file.id, waiting]);

  return {
    hash,
    failed,
    skipped,
    setSkipped,
    canSkip: !file.loading && !hash && file.size >= CHAT_FILE_HASH_OPTIONAL_BYTES,
    percent: file.size > 0 ? Math.min(99, Math.floor((hashedBytes / file.size) * 100)) : 0,
    ready: !file.loading && (Boolean(hash) || skipped),
  };
}
