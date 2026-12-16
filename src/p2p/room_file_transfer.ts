import { selfId } from '@trystero-p2p/core';
import { invoke } from '../platform/commands.ts';
import {
  CHAT_FILE_CHUNK_BYTES,
  CHAT_FILE_IN_FLIGHT_CHUNKS,
  CHAT_FILE_IO_BATCH_BYTES,
  MAX_IMAGE_PREVIEW_BYTES,
  validChatFileHash,
} from '../core/chat/chat_file_limits.ts';
import {
  decodeSignedFileChunk,
  encodeSignedFileChunk,
  fastFileChunkTag,
  fileChunkSignatureData,
  hashFileChunk,
} from '../core/chat/chat_file_wire.ts';
import { readChatFileBytes, writeChatDownloadBytes } from '../core/chat/chat_file_io.ts';
import {
  cancelDirectFile,
  directFileAddress,
  directFileSignature,
  receiveDirectFile,
  validDirectFileOffer,
  type DirectFileOffer,
} from '../core/chat/chat_file_direct.ts';
import {
  cancelIrohFile,
  irohFileSignature,
  irohFileTransportAvailable,
  offerIrohFile,
  receiveIrohFile,
  validIrohFileOffer,
  warmIrohFiles,
  type IrohFileOffer,
} from '../core/chat/chat_file_iroh.ts';
import {
  newFileTimings,
  type FilePacket,
  type FileProgress,
  type FileRequest,
  type FileSession,
  type NativeChatFile,
} from './chat_file_transfer_types.ts';
import { FileTransferLog } from './file_transfer_log.ts';
import type { ChatMessage } from '../core/types.ts';
import type { PeerAuthenticator } from '../core/network/peer_auth.ts';
import type { PeerTracker } from './peer_tracker.ts';
import type { FileBulkChannelManager } from './file_bulk_channel.ts';

export interface RoomFileTransferHost {
  getRoomId(): string;
  getUsername(): string;
  isCreator(): boolean;
  getChatHistory(): ChatMessage[];
  getChatAuth(): PeerAuthenticator | null;
  getPeerTracker(): PeerTracker;
  isPeerPermitted(peerId: string): boolean;
  getFileAction(): { send: (data: unknown, target?: { target: string }) => Promise<void> } | null;
  getFileBulk(): FileBulkChannelManager;
  getPeerConnection(peerId: string): RTCPeerConnection | undefined;
  hasDirectConnectionSnapshot(): boolean;
  peerSupportsIrohFiles(peerId: string): boolean;
  publishChatMessage(msg: ChatMessage): Promise<ChatMessage>;
  onFileRequest(request: FileRequest): void;
  onFileRequestCancelled(requestId: string): void;
  onFileProgress(progress: FileProgress): void;
}

function imageMimeFromName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/bmp';
}

/** Whether the selected file is still the offered one; an offer without a hash pins only its size. */
function matchesOffer(source: NativeChatFile, offer: NonNullable<ChatMessage['file']>): boolean {
  return source.size === offer.size && (!offer.sha256 || source.hash === offer.sha256);
}

/** Manages consent-based chat file offers, direct TLS/WebRTC chunking, and image previews. */
export class RoomFileTransferController {
  private fileSources = new Map<string, { file: NativeChatFile; autoAcceptUntil: number }>();
  private fileSessions = new Map<string, FileSession>();
  private fileDirectRetryAfter = new WeakMap<RTCPeerConnection, number>();
  // Iroh failures are tracked per peer: its route does not depend on the WebRTC pair.
  private fileIrohRetryAfter = new Map<string, number>();
  private pendingFileRequests = new Map<string, FileRequest>();
  private requestedImagePreviews = new Set<string>();
  private revokedFileMessages = new Set<string>();
  private transferLog = new FileTransferLog();
  private host: RoomFileTransferHost;

  constructor(host: RoomFileTransferHost) {
    this.host = host;
  }

  public hasDirectSession(peerId: string, requestId?: string): boolean {
    if (requestId) return Boolean(this.fileSessions.get(requestId)?.direct);
    return [...this.fileSessions.values()].some((session) => session.peerId === peerId && session.direct);
  }

  public cancelTransfersForMessage(messageId: string): void {
    for (const [requestId, session] of this.fileSessions) {
      if (session.messageId === messageId) void this.cancelFileTransfer(requestId);
    }
  }

  public handlePeerRemoved(peerId: string): void {
    for (const [requestId, session] of this.fileSessions) {
      if (session.peerId !== peerId) continue;
      this.fileSessions.delete(requestId);
      void cancelDirectFile(requestId).catch(() => {});
      void cancelIrohFile(requestId).catch(() => {});
      if (session.preview) this.requestedImagePreviews.delete(session.messageId);
      if (session.direction === 'receive' && !session.preview) void invoke('cancel_chat_download', { id: requestId });
      this.emitFileProgress(
        requestId,
        'cancelled',
        session.offset,
        session.messageId,
        session.direction,
        session.total,
      );
    }
    for (const [requestId, request] of this.pendingFileRequests) {
      if (request.peerId === peerId) this.removePendingFileRequest(requestId);
    }
  }

  public async revokeMessage(messageId: string): Promise<void> {
    this.revokedFileMessages.add(messageId);
    for (const [requestId, session] of this.fileSessions) {
      if (session.messageId === messageId) await this.cancelFileTransfer(requestId);
    }
    for (const [requestId, request] of this.pendingFileRequests) {
      if (request.messageId === messageId) {
        this.removePendingFileRequest(requestId);
        try {
          await this.sendFilePacket(request.peerId, { kind: 'deny', requestId, messageId });
        } catch {}
      }
    }
    this.fileSources.delete(messageId);
  }

  public async clearAll(): Promise<void> {
    this.fileSources.clear();
    await Promise.allSettled([...this.fileSessions.keys()].flatMap((id) => [cancelDirectFile(id), cancelIrohFile(id)]));
    await Promise.allSettled(
      [...this.fileSessions]
        .filter(([, session]) => session.direction === 'receive' && !session.preview)
        .map(([id]) => invoke('cancel_chat_download', { id })),
    );
    this.fileSessions.clear();
    this.pendingFileRequests.clear();
    this.requestedImagePreviews.clear();
    this.revokedFileMessages.clear();
  }

  public async offerFile(file: NativeChatFile, name: string, autoAccept: boolean): Promise<ChatMessage> {
    if (!name || name.length > 180 || /[\\/:*?"<>|\x00-\x1f]/.test(name)) throw new Error('Invalid file name');
    if (!validChatFileHash(file.hash, file.size)) throw new Error('File hash is required');
    const checked = await invoke<NativeChatFile>('inspect_chat_file', { id: file.id });
    if (checked.size !== file.size || (file.hash && checked.hash !== file.hash)) throw new Error('Source file changed');
    warmIrohFiles();
    const id = crypto.randomUUID();
    this.fileSources.set(id, { file, autoAcceptUntil: autoAccept ? Date.now() + 10 * 60_000 : 0 });
    try {
      const message = await this.host.publishChatMessage({
        id,
        sender: this.host.getUsername(),
        text: '',
        timestamp: Date.now(),
        authorId: selfId,
        revision: 0,
        isHost: this.host.isCreator(),
        file: {
          name,
          size: file.size,
          sha256: file.hash,
          isImage: file.isImage && /\.(png|jpe?g|gif|webp|bmp)$/i.test(name),
        },
      });
      try {
        await invoke('remember_chat_file_source', { roomId: this.host.getRoomId(), messageId: id, sourceId: file.id });
      } catch (error) {
        console.warn('[Files] Could not remember source for a future session:', error);
      }
      return message;
    } catch (error) {
      this.fileSources.delete(id);
      throw error;
    }
  }

  private async getFileSource(
    messageId: string,
  ): Promise<{ file: NativeChatFile; autoAcceptUntil: number } | undefined> {
    let source = this.fileSources.get(messageId);
    if (!source) {
      const file = await invoke<NativeChatFile | null>('restore_chat_file_source', {
        roomId: this.host.getRoomId(),
        messageId,
      });
      if (file) {
        source = { file, autoAcceptUntil: 0 };
        this.fileSources.set(messageId, source);
      }
    }
    return source;
  }

  public async getOwnImageSource(messageId: string): Promise<NativeChatFile | null> {
    const chatAuth = this.host.getChatAuth();
    const message = this.host.getChatHistory().find((item) => item.id === messageId);
    if (!chatAuth || message?.authorKey !== chatAuth.publicKey || !message.file?.isImage) return null;
    if (message.deletedAt || this.revokedFileMessages.has(messageId)) throw new Error('Image offer unavailable');
    const source = await this.getFileSource(messageId);
    if (!source) throw new Error('Local image source unavailable');
    const checked = await invoke<NativeChatFile>('inspect_chat_file', { id: source.file.id });
    if (!matchesOffer(checked, message.file) || checked.path !== source.file.path)
      throw new Error('Source file changed or moved');
    return checked;
  }

  public async requestFile(messageId: string, saveAs: boolean): Promise<string | null> {
    const chatAuth = this.host.getChatAuth();
    const message = this.host.getChatHistory().find((item) => item.id === messageId && !item.deletedAt);
    const authorPeerId =
      message?.authorKey &&
      this.host
        .getPeerTracker()
        .getVerifiedPeers()
        .find((peer) => chatAuth?.getKnownKey(peer.id) === message.authorKey)?.id;
    if (
      !message?.file ||
      !authorPeerId ||
      message.authorKey === chatAuth?.publicKey ||
      !this.host.isPeerPermitted(authorPeerId)
    ) {
      throw new Error('File author is not directly connected');
    }
    if (this.host.peerSupportsIrohFiles(authorPeerId)) warmIrohFiles();
    const requestId = crypto.randomUUID();
    if (this.fileSessions.size >= 8) throw new Error('Too many active transfers');
    if (
      !(await invoke<boolean>('choose_chat_download', {
        id: requestId,
        name: message.file.name,
        size: message.file.size,
        hash: message.file.sha256,
        saveAs,
      }))
    )
      return null;
    this.fileSessions.set(requestId, {
      messageId,
      peerId: authorPeerId,
      peerName: message.sender,
      offset: 0,
      total: message.file.size,
      direction: 'receive',
      timings: newFileTimings(),
    });
    this.transferLog.begin(requestId);
    this.emitFileProgress(requestId, 'pending');
    try {
      await this.sendFilePacket(authorPeerId, { kind: 'request', requestId, messageId });
    } catch (error) {
      this.fileSessions.delete(requestId);
      await invoke('cancel_chat_download', { id: requestId });
      this.emitFileProgress(requestId, 'error', 0, messageId, 'receive', message.file.size);
      throw error;
    }
    return requestId;
  }

  public async requestFilePreview(messageId: string): Promise<void> {
    const chatAuth = this.host.getChatAuth();
    const message = this.host.getChatHistory().find((item) => item.id === messageId && !item.deletedAt);
    const authorPeerId =
      message?.authorKey &&
      this.host
        .getPeerTracker()
        .getVerifiedPeers()
        .find((peer) => chatAuth?.getKnownKey(peer.id) === message.authorKey)?.id;
    if (
      !message?.file?.isImage ||
      message.file.size > MAX_IMAGE_PREVIEW_BYTES ||
      !authorPeerId ||
      message.authorKey === chatAuth?.publicKey ||
      this.requestedImagePreviews.has(messageId) ||
      !this.host.isPeerPermitted(authorPeerId) ||
      this.fileSessions.size >= 8
    ) {
      throw new Error('Image preview unavailable');
    }
    this.requestedImagePreviews.add(messageId);
    const requestId = crypto.randomUUID();
    this.fileSessions.set(requestId, {
      messageId,
      peerId: authorPeerId,
      peerName: message.sender,
      offset: 0,
      total: message.file.size,
      direction: 'receive',
      preview: true,
      chunks: [],
      timings: newFileTimings(),
    });
    this.emitFileProgress(requestId, 'pending');
    try {
      await this.sendFilePacket(authorPeerId, { kind: 'request', requestId, messageId, preview: true });
    } catch (error) {
      this.fileSessions.delete(requestId);
      this.requestedImagePreviews.delete(messageId);
      this.emitFileProgress(requestId, 'error', 0, messageId, 'receive', message.file.size);
      throw error;
    }
  }

  private removePendingFileRequest(requestId: string): void {
    if (this.pendingFileRequests.delete(requestId)) this.host.onFileRequestCancelled(requestId);
  }

  public async answerFileRequest(requestId: string, accept: boolean): Promise<void> {
    const request = this.pendingFileRequests.get(requestId);
    if (!request) return;
    this.removePendingFileRequest(requestId);
    const source = this.fileSources.get(request.messageId);
    const message = this.host.getChatHistory().find((item) => item.id === request.messageId && !item.deletedAt);
    if (!accept || !source || !message?.file || this.revokedFileMessages.has(request.messageId)) {
      await this.sendFilePacket(request.peerId, { kind: 'deny', requestId, messageId: request.messageId });
      return;
    }
    if (!request.preview) this.transferLog.begin(requestId);
    try {
      const checked = await invoke<NativeChatFile>('inspect_chat_file', { id: source.file.id });
      if (!matchesOffer(checked, message.file) || checked.path !== source.file.path) {
        throw new Error('Source file changed or moved');
      }
      if (this.revokedFileMessages.has(request.messageId)) throw new Error('File offer was revoked');
      let direct: DirectFileOffer | undefined;
      if (checked.size > 0 && !request.preview) {
        try {
          const pc = this.host.getPeerConnection(request.peerId);
          const address =
            pc && (this.fileDirectRetryAfter.get(pc) ?? 0) <= Date.now()
              ? await directFileAddress(pc, 'local', undefined, this.host.hasDirectConnectionSnapshot())
              : null;
          if (address && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)
            direct = await invoke<DirectFileOffer>('offer_direct_chat_file', {
              id: requestId,
              sourceId: source.file.id,
              address,
              size: checked.size,
            });
        } catch (error) {
          console.debug('[Files] Direct transport unavailable:', error);
        }
      }
      // Without a direct host route, Iroh can still hole-punch or relay a native stream.
      let iroh: IrohFileOffer | undefined;
      if (
        !direct &&
        checked.size > 0 &&
        !request.preview &&
        irohFileTransportAvailable() &&
        this.host.peerSupportsIrohFiles(request.peerId) &&
        (this.fileIrohRetryAfter.get(request.peerId) ?? 0) <= Date.now()
      ) {
        try {
          iroh = await offerIrohFile(requestId, source.file.id, checked.size);
        } catch (error) {
          console.debug('[Files] Iroh transport unavailable:', error);
        }
      }
      if (checked.size > 0) this.host.getFileBulk().ensure(request.peerId);
      if (!this.host.getPeerTracker().isVerified(request.peerId) || this.revokedFileMessages.has(request.messageId)) {
        await cancelDirectFile(requestId);
        await cancelIrohFile(requestId);
        throw new Error('File request is no longer available');
      }
      this.fileSessions.set(requestId, {
        messageId: request.messageId,
        peerId: request.peerId,
        peerName: request.peerName,
        sourceId: source.file.id,
        offset: 0,
        total: checked.size,
        direction: 'send',
        preview: request.preview,
        direct: Boolean(direct || iroh),
        ...(direct ? { nativeTransport: 'tls' as const } : iroh ? { nativeTransport: 'iroh' as const } : {}),
        sentOffset: direct || iroh ? checked.size : 0,
        timings: newFileTimings(),
      });
      this.emitFileProgress(requestId, 'active');
      await this.sendFilePacket(request.peerId, {
        kind: 'accept',
        requestId,
        messageId: request.messageId,
        ...(direct ? { direct } : {}),
        ...(iroh ? { iroh } : {}),
      });
      if (checked.size === 0) {
        this.fileSessions.delete(requestId);
        this.emitFileProgress(requestId, 'complete', 0, request.messageId, 'send', 0);
      }
    } catch (error) {
      this.fileSessions.delete(requestId);
      await cancelDirectFile(requestId).catch(() => {});
      await cancelIrohFile(requestId).catch(() => {});
      await this.sendFilePacket(request.peerId, { kind: 'deny', requestId, messageId: request.messageId });
      this.host.onFileProgress({
        requestId,
        messageId: request.messageId,
        direction: 'send',
        bytes: 0,
        total: message.file.size,
        status: 'error',
        error: String(error),
        peerId: request.peerId,
        previewOnly: request.preview,
      });
    }
  }

  public async cancelFileTransfer(requestId: string): Promise<void> {
    const session = this.fileSessions.get(requestId);
    if (!session) return;
    this.fileSessions.delete(requestId);
    await cancelDirectFile(requestId).catch(() => {});
    await cancelIrohFile(requestId).catch(() => {});
    if (session.preview && session.direction === 'receive') this.requestedImagePreviews.delete(session.messageId);
    if (session.direction === 'receive' && !session.preview) await invoke('cancel_chat_download', { id: requestId });
    try {
      await this.sendFilePacket(session.peerId, { kind: 'cancel', requestId, messageId: session.messageId });
    } catch {}
    this.emitFileProgress(requestId, 'cancelled', session.offset, session.messageId, session.direction, session.total);
  }

  private emitFileProgress(
    requestId: string,
    status: FileProgress['status'],
    bytes?: number,
    messageId?: string,
    direction?: FileProgress['direction'],
    total?: number,
    preview?: string,
    previewBytes?: Uint8Array,
    saved?: boolean,
  ): void {
    const session = this.fileSessions.get(requestId);
    if (!session && (!messageId || !direction || total === undefined)) return;
    const progress: FileProgress = {
      requestId,
      messageId: messageId ?? session!.messageId,
      direction: direction ?? session!.direction,
      bytes: bytes ?? session!.offset,
      total: total ?? session!.total,
      status,
      preview,
      previewBytes,
      saved,
      peerId: session?.peerId,
      peerName: session?.peerName,
      previewOnly: session?.preview,
      nativeDirect: session ? Boolean(session.direct) : undefined,
      timings: session && !session.direct ? { ...session.timings } : undefined,
    };
    this.transferLog.track(progress, session);
    this.host.onFileProgress(progress);
  }

  private async sendFilePacket(peerId: string, payload: Omit<FilePacket, 'signature'>): Promise<string> {
    const fileAction = this.host.getFileAction();
    const chatAuth = this.host.getChatAuth();
    if (
      !fileAction ||
      !chatAuth ||
      !this.host.getPeerTracker().isVerified(peerId) ||
      !this.host.isPeerPermitted(peerId)
    )
      throw new Error('Peer unavailable');
    const signed = [
      payload.kind,
      payload.requestId,
      payload.messageId,
      payload.offset ?? null,
      Boolean(payload.preview),
      directFileSignature(payload.direct),
      ...(payload.iroh ? [irohFileSignature(payload.iroh)] : []),
    ];
    const signature = await chatAuth.signControl('chat-file-control-v3', signed);
    await fileAction.send({ ...payload, signature }, { target: peerId });
    return signature;
  }

  private async prepareFileChunk(
    session: FileSession,
    requestId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<Uint8Array> {
    const peerId = session.peerId;
    const chatAuth = this.host.getChatAuth();
    if (
      !this.host.getFileAction() ||
      !chatAuth ||
      !this.host.getPeerTracker().isVerified(peerId) ||
      !this.host.isPeerPermitted(peerId)
    )
      throw new Error('Peer unavailable');
    const prepareStart = performance.now();
    const hash = session.sessionToken
      ? fastFileChunkTag(bytes, session.sessionToken, offset)
      : await hashFileChunk(bytes);
    const unsigned = { requestId, messageId: session.messageId, offset, hash };
    const signature =
      session.sessionToken || (await chatAuth.signControl('chat-file-chunk-v2', fileChunkSignatureData(unsigned)));
    const packet = encodeSignedFileChunk({ ...unsigned, signature }, bytes);
    session.timings.prepareMs += performance.now() - prepareStart;
    return packet;
  }

  private async sendNextFileChunks(requestId: string): Promise<void> {
    const session = this.fileSessions.get(requestId);
    if (!session || session.direction !== 'send' || !session.sourceId || session.sending) return;
    session.sending = true;
    try {
      let prefetched: { offset: number; length: number; promise: Promise<Uint8Array> } | null = null;
      while (this.fileSessions.get(requestId) === session && (session.sentOffset ?? 0) < session.total) {
        const fastSession = Boolean(session.sessionToken || session.ackedOnce);
        const ioBatchBytes = session.sessionToken ? 256 * CHAT_FILE_CHUNK_BYTES : CHAT_FILE_IO_BATCH_BYTES;
        const maxWindowBytes = (fastSession ? 2048 : CHAT_FILE_IN_FLIGHT_CHUNKS) * CHAT_FILE_CHUNK_BYTES;
        if ((session.sentOffset ?? 0) - session.offset >= maxWindowBytes) break;
        const offset = session.sentOffset ?? 0;
        const length = Math.min(ioBatchBytes, session.total - offset, maxWindowBytes - (offset - session.offset));
        const readStart = performance.now();
        const bytes: Uint8Array =
          prefetched && prefetched.offset === offset && prefetched.length === length
            ? await prefetched.promise
            : await readChatFileBytes(session.sourceId, offset, length);
        prefetched = null;
        session.timings.readMs += performance.now() - readStart;
        if (this.fileSessions.get(requestId) !== session) return;
        if (bytes.length !== length) throw new Error('Source file changed or truncated');
        const nextOffset: number = offset + length;
        const nextFast = Boolean(session.sessionToken || session.ackedOnce);
        const nextBatchBytes = session.sessionToken ? 256 * CHAT_FILE_CHUNK_BYTES : CHAT_FILE_IO_BATCH_BYTES;
        const nextWindowBytes = (nextFast ? 2048 : CHAT_FILE_IN_FLIGHT_CHUNKS) * CHAT_FILE_CHUNK_BYTES;
        const nextLength = Math.min(
          nextBatchBytes,
          session.total - nextOffset,
          nextWindowBytes - (nextOffset - session.offset),
        );
        if (nextFast && nextLength > 0) {
          prefetched = {
            offset: nextOffset,
            length: nextLength,
            promise: readChatFileBytes(session.sourceId, nextOffset, nextLength),
          };
        }
        const preparing: Promise<Uint8Array>[] = [];
        for (let index = 0; index < bytes.length; index += CHAT_FILE_CHUNK_BYTES) {
          preparing.push(
            this.prepareFileChunk(
              session,
              requestId,
              offset + index,
              bytes.subarray(index, index + CHAT_FILE_CHUNK_BYTES),
            ),
          );
        }
        const packets = await Promise.all(preparing);
        for (let index = 0; index < packets.length; index++) {
          if (this.fileSessions.get(requestId) !== session) return;
          session.sentOffset = offset + Math.min((index + 1) * CHAT_FILE_CHUNK_BYTES, bytes.length);
          const wireStart = performance.now();
          await this.host
            .getFileBulk()
            .send(session.peerId, packets[index], () => this.fileSessions.get(requestId) === session);
          session.timings.wireMs += performance.now() - wireStart;
        }
      }
      if (prefetched) await prefetched.promise.catch(() => {});
    } catch (error) {
      await this.cancelFileTransfer(requestId);
      this.emitFileProgress(requestId, 'error', session.offset, session.messageId, 'send', session.total);
      console.warn('[Files] Failed to send chunk:', error);
    } finally {
      session.sending = false;
      const fastSession = Boolean(session.sessionToken || session.ackedOnce);
      const maxWindowBytes = (fastSession ? 2048 : CHAT_FILE_IN_FLIGHT_CHUNKS) * CHAT_FILE_CHUNK_BYTES;
      if (
        this.fileSessions.get(requestId) === session &&
        (session.sentOffset ?? 0) < session.total &&
        (session.sentOffset ?? 0) - session.offset < maxWindowBytes
      ) {
        void this.sendNextFileChunks(requestId);
      }
    }
  }

  public async handleFilePacket(packet: FilePacket, peerId: string): Promise<void> {
    if (
      !packet ||
      typeof packet.requestId !== 'string' ||
      packet.requestId.length > 80 ||
      typeof packet.messageId !== 'string' ||
      packet.messageId.length > 80 ||
      !['request', 'accept', 'ready', 'deny', 'ack', 'cancel'].includes(packet.kind) ||
      (packet.offset !== undefined && (!Number.isSafeInteger(packet.offset) || packet.offset < 0)) ||
      'data' in packet ||
      (packet.preview !== undefined && typeof packet.preview !== 'boolean') ||
      (packet.direct !== undefined && (packet.kind !== 'accept' || !validDirectFileOffer(packet.direct))) ||
      (packet.iroh !== undefined &&
        (packet.kind !== 'accept' || packet.direct !== undefined || !validIrohFileOffer(packet.iroh)))
    )
      return;
    const chatAuth = this.host.getChatAuth();
    const key = chatAuth?.getKnownKey(peerId);
    if (
      !key ||
      !(await chatAuth!.verifyControl(
        'chat-file-control-v3',
        [
          packet.kind,
          packet.requestId,
          packet.messageId,
          packet.offset ?? null,
          Boolean(packet.preview),
          directFileSignature(packet.direct),
          ...(packet.iroh ? [irohFileSignature(packet.iroh)] : []),
        ],
        packet.signature,
        key,
      ))
    )
      return;
    const message = this.host.getChatHistory().find((item) => item.id === packet.messageId);
    if (!message?.file) return;
    if (packet.kind === 'request') {
      if (
        message.authorKey === chatAuth?.publicKey &&
        (message.deletedAt || this.revokedFileMessages.has(message.id))
      ) {
        await this.sendFilePacket(peerId, { kind: 'deny', requestId: packet.requestId, messageId: message.id });
        return;
      }
      if (
        message.authorKey !== chatAuth?.publicKey ||
        this.pendingFileRequests.size >= 8 ||
        this.fileSessions.size >= 8 ||
        this.pendingFileRequests.has(packet.requestId) ||
        this.fileSessions.has(packet.requestId)
      )
        return;
      let source: Awaited<ReturnType<RoomFileTransferController['getFileSource']>>;
      try {
        source = await this.getFileSource(message.id);
      } catch {}
      if (!source) {
        await this.sendFilePacket(peerId, { kind: 'deny', requestId: packet.requestId, messageId: message.id });
        return;
      }
      const request: FileRequest = {
        requestId: packet.requestId,
        messageId: message.id,
        peerId,
        peerName: this.host.getPeerTracker().getUsername(peerId) || 'Participante',
        path: source.file.path,
        name: message.file.name,
        preview: Boolean(packet.preview && message.file.isImage && message.file.size <= MAX_IMAGE_PREVIEW_BYTES),
      };
      if (!request.preview && this.host.peerSupportsIrohFiles(peerId)) warmIrohFiles();
      this.pendingFileRequests.set(packet.requestId, request);
      if (Date.now() < source.autoAcceptUntil) void this.answerFileRequest(packet.requestId, true);
      else this.host.onFileRequest(request);
      return;
    }
    const session = this.fileSessions.get(packet.requestId);
    if (packet.kind === 'cancel' && !session) {
      const pending = this.pendingFileRequests.get(packet.requestId);
      if (pending?.peerId === peerId && pending.messageId === packet.messageId) {
        this.removePendingFileRequest(packet.requestId);
      }
      return;
    }
    if (!session || session.peerId !== peerId || session.messageId !== packet.messageId) return;
    if (packet.kind === 'cancel' || packet.kind === 'deny') {
      this.fileSessions.delete(packet.requestId);
      await cancelDirectFile(packet.requestId).catch(() => {});
      await cancelIrohFile(packet.requestId).catch(() => {});
      if (session.preview && session.direction === 'receive') this.requestedImagePreviews.delete(session.messageId);
      if (session.direction === 'receive' && !session.preview)
        await invoke('cancel_chat_download', { id: packet.requestId });
      this.emitFileProgress(
        packet.requestId,
        'cancelled',
        session.offset,
        session.messageId,
        session.direction,
        session.total,
      );
      return;
    }
    if (session.direction === 'receive' && message.authorKey === chatAuth?.getKnownKey(peerId)) {
      if (packet.kind === 'accept') {
        if (session.startedTransfer) return;
        session.startedTransfer = true;
        if (session.total === 0) await this.finishReceivedFile(packet.requestId, session, message);
        else {
          this.emitFileProgress(packet.requestId, 'active');
          try {
            if (
              packet.direct &&
              !session.preview &&
              (await this.tryReceiveDirectFile(packet.requestId, session, message, packet.direct))
            )
              return;
            if (
              packet.iroh &&
              !session.preview &&
              irohFileTransportAvailable() &&
              (await this.tryReceiveIrohFile(packet.requestId, session, message, packet.iroh))
            )
              return;
            if (this.fileSessions.get(packet.requestId) !== session) return;
            this.host.getFileBulk().ensure(peerId);
            await this.host.getFileBulk().ready(peerId);
            if (this.fileSessions.get(packet.requestId) === session) {
              const sig = await this.sendFilePacket(peerId, {
                kind: 'ready',
                requestId: packet.requestId,
                messageId: packet.messageId,
              });
              if (typeof sig === 'string' && sig.length === 128) session.sessionToken = sig;
            }
          } catch (error) {
            console.warn('[Files] Bulk channel failed to open:', error);
            await this.cancelFileTransfer(packet.requestId);
          }
        }
      }
    } else if (session.direction === 'send' && packet.kind === 'ready') {
      try {
        if (typeof packet.signature === 'string' && packet.signature.length === 128) {
          session.sessionToken = packet.signature;
        }
        if (session.direct) {
          if (session.nativeTransport === 'iroh') {
            this.fileIrohRetryAfter.set(peerId, Date.now() + 5 * 60_000);
            await cancelIrohFile(packet.requestId);
          } else {
            const pc = this.host.getPeerConnection(peerId);
            if (pc) this.fileDirectRetryAfter.set(pc, Date.now() + 5 * 60_000);
            await cancelDirectFile(packet.requestId);
          }
          session.direct = false;
          session.nativeTransport = undefined;
          session.sentOffset = 0;
        }
        await this.host.getFileBulk().ready(peerId);
        if (this.fileSessions.get(packet.requestId) === session) await this.sendNextFileChunks(packet.requestId);
      } catch (error) {
        console.warn('[Files] Bulk channel failed to open:', error);
        await this.cancelFileTransfer(packet.requestId);
      }
    } else if (
      session.direction === 'send' &&
      packet.kind === 'ack' &&
      packet.offset !== undefined &&
      packet.offset > session.offset &&
      packet.offset <= (session.sentOffset ?? 0)
    ) {
      session.offset = packet.offset;
      session.ackedOnce = true;
      this.emitFileProgress(packet.requestId, 'active');
      if (session.offset === session.total) {
        this.fileSessions.delete(packet.requestId);
        this.emitFileProgress(packet.requestId, 'complete', session.offset, session.messageId, 'send', session.total);
      } else if (!session.direct) await this.sendNextFileChunks(packet.requestId);
    }
  }

  private async tryReceiveDirectFile(
    requestId: string,
    session: FileSession,
    message: ChatMessage,
    offer: DirectFileOffer,
  ): Promise<boolean> {
    const address = await directFileAddress(
      this.host.getPeerConnection(session.peerId),
      'remote',
      offer.address,
      this.host.hasDirectConnectionSnapshot(),
    );
    if (!address) return false;
    return this.receiveNativeFile(requestId, session, message, 'Direct', (onProgress) =>
      receiveDirectFile(requestId, address, offer, session.total, onProgress),
    );
  }

  private tryReceiveIrohFile(
    requestId: string,
    session: FileSession,
    message: ChatMessage,
    offer: IrohFileOffer,
  ): Promise<boolean> {
    return this.receiveNativeFile(requestId, session, message, 'Iroh', (onProgress) =>
      receiveIrohFile(requestId, offer, session.total, onProgress),
    );
  }

  /**
   * Runs a native disk-to-disk stream with signed progress acknowledgments. Returns false
   * when it fails before any byte was written, so the caller falls back to WebRTC.
   */
  private async receiveNativeFile(
    requestId: string,
    session: FileSession,
    message: ChatMessage,
    label: 'Direct' | 'Iroh',
    run: (onProgress: (bytes: number) => void) => Promise<{ bytes: number; error: string | null }>,
  ): Promise<boolean> {
    session.direct = true;
    session.nativeTransport = label === 'Iroh' ? 'iroh' : 'tls';
    try {
      const result = await run((bytes) => {
        if (this.fileSessions.get(requestId) !== session || bytes < session.offset || bytes > session.total) return;
        session.offset = bytes;
        this.emitFileProgress(requestId, 'active');
        if (bytes < session.total)
          void this.sendFilePacket(session.peerId, {
            kind: 'ack',
            requestId,
            messageId: session.messageId,
            offset: bytes,
          }).catch(() => {});
      });
      if (this.fileSessions.get(requestId) !== session) return true;
      session.offset = result.bytes;
      if (result.error) throw new Error(result.error);
      if (result.bytes !== session.total) throw new Error(`Incomplete ${label} file transfer`);
      await this.finishReceivedFile(requestId, session, message);
      await this.sendFilePacket(session.peerId, {
        kind: 'ack',
        requestId,
        messageId: session.messageId,
        offset: session.total,
      });
      return true;
    } catch (error) {
      if (this.fileSessions.get(requestId) !== session) return true;
      if (session.offset !== 0) throw error;
      console.debug(`[Files] ${label} connection failed; using WebRTC:`, error);
      session.direct = false;
      session.nativeTransport = undefined;
      return false;
    }
  }

  public async handleFileChunkWire(packet: Uint8Array, peerId: string): Promise<void> {
    const decoded = decodeSignedFileChunk(packet);
    if (!decoded || !this.host.getPeerTracker().isVerified(peerId) || !this.host.isPeerPermitted(peerId)) return;
    const { header, bytes } = decoded;
    const session = this.fileSessions.get(header.requestId);
    const message = this.host.getChatHistory().find((item) => item.id === header.messageId);
    const chatAuth = this.host.getChatAuth();
    const key = chatAuth?.getKnownKey(peerId);
    const maxInFlightChunks = session?.sessionToken ? 2048 : CHAT_FILE_IN_FLIGHT_CHUNKS;
    if (
      !session ||
      !message?.file ||
      !key ||
      message.authorKey !== key ||
      session.direction !== 'receive' ||
      session.direct ||
      session.peerId !== peerId ||
      session.messageId !== header.messageId ||
      header.offset < (session.writingUntil ?? session.offset) ||
      header.offset >= session.total ||
      header.offset - session.offset > maxInFlightChunks * CHAT_FILE_CHUNK_BYTES ||
      header.offset + bytes.length > session.total ||
      session.pendingChunks?.has(header.offset) ||
      (session.pendingChunks?.size ?? 0) >= maxInFlightChunks + 1
    )
      return;
    const verifyStart = performance.now();
    const fastTokenMatch = Boolean(session.sessionToken) && header.signature === session.sessionToken;
    const valid =
      fastTokenMatch && fastFileChunkTag(bytes, session.sessionToken!, header.offset) === header.hash
        ? true
        : (await hashFileChunk(bytes)) === header.hash &&
          (fastTokenMatch ||
            (await chatAuth!.verifyControl(
              'chat-file-chunk-v2',
              fileChunkSignatureData(header),
              header.signature,
              key,
            )));
    session.timings.verifyMs += performance.now() - verifyStart;
    if (!valid) return;
    if (
      this.fileSessions.get(header.requestId) !== session ||
      header.offset < (session.writingUntil ?? session.offset) ||
      session.pendingChunks?.has(header.offset) ||
      (session.pendingChunks?.size ?? 0) >= maxInFlightChunks + 1
    )
      return;
    session.pendingChunks ??= new Map();
    session.pendingChunks.set(header.offset, bytes);
    await this.processReceivedFileChunks(header.requestId, session, message);
  }

  private async processReceivedFileChunks(
    requestId: string,
    session: FileSession,
    message: ChatMessage,
  ): Promise<void> {
    if (session.receiving) return;
    session.receiving = true;
    try {
      while (this.fileSessions.get(requestId) === session) {
        if (!session.pendingChunks?.has(session.offset)) break;
        const maxWriteBatch = session.sessionToken ? 256 * CHAT_FILE_CHUNK_BYTES : CHAT_FILE_IO_BATCH_BYTES;
        if (session.sessionToken && !session.preview) {
          await new Promise<void>((resolve) => queueMicrotask(resolve));
          if (this.fileSessions.get(requestId) !== session || !session.pendingChunks?.has(session.offset)) break;
        }
        const offset = session.offset;
        const batch: Uint8Array[] = [];
        let length = 0;
        while (session.pendingChunks.has(offset + length)) {
          const bytes = session.pendingChunks.get(offset + length)!;
          if (
            bytes.length === 0 ||
            bytes.length > CHAT_FILE_CHUNK_BYTES ||
            offset + length + bytes.length > session.total
          )
            throw new Error('Invalid file chunk');
          if (length + bytes.length > maxWriteBatch) break;
          session.pendingChunks.delete(offset + length);
          batch.push(bytes);
          length += bytes.length;
        }
        session.writingUntil = offset + length;
        const writeStart = performance.now();
        if (session.preview) {
          session.chunks!.push(...batch);
          session.offset += length;
        } else {
          const bytes = new Uint8Array(length);
          let index = 0;
          for (const chunk of batch) {
            bytes.set(chunk, index);
            index += chunk.length;
          }
          const written = await writeChatDownloadBytes(requestId, offset, bytes);
          if (this.fileSessions.get(requestId) !== session) return;
          if (written !== offset + length) throw new Error('Invalid download write offset');
          session.offset = written;
        }
        session.writingUntil = undefined;
        session.timings.writeMs += performance.now() - writeStart;
        this.emitFileProgress(requestId, 'active');
        if (session.offset === session.total) await this.finishReceivedFile(requestId, session, message);
        const shouldAck =
          !session.sessionToken ||
          session.offset === session.total ||
          !session.pendingChunks?.has(session.offset) ||
          session.offset - (session.lastAckOffset ?? 0) >= maxWriteBatch;
        if (shouldAck) {
          session.lastAckOffset = session.offset;
          const ackStart = performance.now();
          await this.sendFilePacket(session.peerId, {
            kind: 'ack',
            requestId,
            messageId: session.messageId,
            offset: session.offset,
          });
          session.timings.ackMs += performance.now() - ackStart;
        }
      }
    } catch (error) {
      if (this.fileSessions.get(requestId) === session) {
        await this.cancelFileTransfer(requestId);
        this.emitFileProgress(requestId, 'error', session.offset, session.messageId, 'receive', session.total);
        console.warn('[Files] Rejected received chunk:', error);
      }
    } finally {
      session.receiving = false;
      session.writingUntil = undefined;
      if (this.fileSessions.get(requestId) === session && session.pendingChunks?.has(session.offset)) {
        void this.processReceivedFileChunks(requestId, session, message);
      }
    }
  }

  private async finishReceivedFile(requestId: string, session: FileSession, message: ChatMessage): Promise<void> {
    if (session.preview) {
      const bytes = new Uint8Array(session.total);
      let offset = 0;
      for (const chunk of session.chunks ?? []) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== session.total) throw new Error('Incomplete image preview');
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (value) =>
        value.toString(16).padStart(2, '0'),
      ).join('');
      if (hash !== message.file?.sha256) throw new Error('Image signature mismatch');
      const preview = URL.createObjectURL(new Blob([bytes], { type: imageMimeFromName(message.file.name) }));
      this.fileSessions.delete(requestId);
      this.emitFileProgress(
        requestId,
        'complete',
        session.total,
        session.messageId,
        'receive',
        session.total,
        preview,
        bytes,
      );
      return;
    }
    await invoke<string>('finish_chat_download', { id: requestId });
    this.fileSessions.delete(requestId);
    let preview: string | undefined;
    if (message.file?.isImage && session.total <= MAX_IMAGE_PREVIEW_BYTES) {
      try {
        const data = await invoke<string>('read_chat_image_preview', { id: requestId });
        preview = `data:${imageMimeFromName(message.file.name)};base64,${data}`;
      } catch {}
    }
    this.emitFileProgress(
      requestId,
      'complete',
      session.total,
      session.messageId,
      'receive',
      session.total,
      preview,
      undefined,
      true,
    );
  }
}
