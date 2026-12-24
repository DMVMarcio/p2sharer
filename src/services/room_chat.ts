import type { GroupRoomManager } from '../p2p/group_room.ts';
import type { ChatMessage, PeerInfo } from '../core/types.ts';
import type { FileProgress, FileRequest, NativeChatFile } from '../p2p/chat_file_transfer_types.ts';
import { mergeChatHistory, nextChatOrder } from '../core/chat/chat_history.ts';
import { CHAT_FILE_CHUNK_BYTES, MAX_IMAGE_PREVIEW_BYTES } from '../core/chat/chat_file_limits.ts';
import { profileStats } from '../core/profile/profile_stats.ts';
import { invoke } from '../platform/commands.ts';
import { t } from '../i18n/index.ts';
import { chatMessagePreview, shouldNotifyChat, shouldPlayChatSound } from '../core/chat/chat_notifications.ts';
import { stateStore } from '../core/state_store.ts';
import { soundEffects } from '../ui/sound_effects.ts';
import { roomNotifications } from './room_notifications.ts';

/** What room chat needs from the room service. */
export interface RoomChatHost {
  readonly roomManager: GroupRoomManager | null;
  readonly peers: PeerInfo[];
  /** Tells room consumers that chat or transfer state changed. */
  notify(): void;
}

/**
 * Room chat and file transfers as the interface sees them: the message list, file offers
 * waiting for consent, transfer progress and speed, image previews, local saves and the
 * actions that send, edit, delete, offer, request and save.
 */
export class RoomChat {
  public chatMessages: ChatMessage[] = [];
  public fileRequests: FileRequest[] = [];
  public fileProgress: Record<string, FileProgress> = {};
  public localFilePreviews: Record<string, string> = {};
  public imagePreviews: Record<string, string> = {};
  public savedDownloads: Record<string, string> = {};
  public imagePreviewBytes: Record<string, Uint8Array> = {};
  public transferRates = new Map<string, { at: number; bytes: number; speed: number }>();
  public transferRouteChecks = new Map<string, number>();
  public localSaveIds = new Set<string>();
  public cancelledLocalSaves = new Set<string>();
  private readonly host: RoomChatHost;

  constructor(host: RoomChatHost) {
    this.host = host;
  }

  public sendChatMessage(text: string, replyToId?: string): void {
    if (!text.trim() || !this.host.roomManager) return;
    void this.host.roomManager
      .sendChatMessage(text.trim(), replyToId)
      .then(() => profileStats.messageSent())
      .catch((error) => console.warn('[Chat] Failed to sign or send message:', error));
  }

  public async offerFile(file: NativeChatFile, name: string, autoAccept: boolean): Promise<void> {
    if (!this.host.roomManager) throw new Error('Room unavailable');
    const message = await this.host.roomManager.offerFile(file, name, autoAccept);
    if (message.file?.isImage && file.size <= MAX_IMAGE_PREVIEW_BYTES) {
      try {
        const data = await invoke<string>('read_chat_image_preview', { id: file.id });
        const extension = file.name.split('.').pop()?.toLowerCase();
        const mime =
          extension === 'jpg' || extension === 'jpeg'
            ? 'image/jpeg'
            : extension === 'png'
              ? 'image/png'
              : extension === 'gif'
                ? 'image/gif'
                : extension === 'webp'
                  ? 'image/webp'
                  : 'image/bmp';
        this.localFilePreviews = { ...this.localFilePreviews, [message.id]: `data:${mime};base64,${data}` };
        this.host.notify();
      } catch {}
    }
  }

  public async requestFile(messageId: string, saveAs: boolean): Promise<string | null> {
    if (!this.host.roomManager) throw new Error('Room unavailable');
    if (this.imagePreviewBytes[messageId]) return this.saveLocalImage(messageId, saveAs);
    const source = await this.host.roomManager.getOwnImageSource(messageId);
    if (source) return this.saveLocalImage(messageId, saveAs, source);
    return this.host.roomManager.requestFile(messageId, saveAs);
  }

  public requestFilePreview(messageId: string): Promise<void> {
    if (!this.host.roomManager) throw new Error('Room unavailable');
    return this.host.roomManager.requestFilePreview(messageId);
  }

  public recordFileProgress(progress: FileProgress): void {
    const { previewBytes, ...reported } = progress;
    const previous = this.fileProgress[progress.requestId];
    const message = this.chatMessages.find((item) => item.id === progress.messageId);
    const peer = this.host.peers.find((item) => item.id === progress.peerId);
    let bytesPerSecond = previous?.bytesPerSecond ?? 0;
    if (progress.status === 'active') {
      const now = performance.now();
      const sample = this.transferRates.get(progress.requestId);
      if (!sample) this.transferRates.set(progress.requestId, { at: now, bytes: progress.bytes, speed: 0 });
      else if (now - sample.at >= 100 && progress.bytes >= sample.bytes) {
        const instant = ((progress.bytes - sample.bytes) * 1000) / (now - sample.at);
        bytesPerSecond = sample.speed ? sample.speed * 0.65 + instant * 0.35 : instant;
        this.transferRates.set(progress.requestId, { at: now, bytes: progress.bytes, speed: bytesPerSecond });
      }
    } else if (progress.status !== 'pending') this.transferRates.delete(progress.requestId);
    const nativeDirect = progress.nativeDirect ?? previous?.nativeDirect;
    const transportChanged = nativeDirect !== previous?.nativeDirect;
    if (transportChanged) this.transferRouteChecks.delete(progress.requestId);
    const entry: FileProgress = {
      ...previous,
      ...reported,
      nativeDirect,
      transport: transportChanged ? undefined : (progress.transport ?? previous?.transport),
      fileName: progress.fileName ?? previous?.fileName ?? message?.file?.name ?? t('message.ba8a452f2f83'),
      peerName:
        progress.peerName ??
        previous?.peerName ??
        peer?.username ??
        (progress.direction === 'receive' ? message?.sender : undefined) ??
        t('message.1e97ddf60a0f'),
      peerId: progress.peerId ?? previous?.peerId,
      previewOnly: progress.previewOnly ?? previous?.previewOnly,
      startedAt: previous?.startedAt ?? Date.now(),
      isImage: progress.isImage ?? previous?.isImage ?? message?.file?.isImage ?? false,
      bytesPerSecond,
      timings: nativeDirect ? undefined : (progress.timings ?? previous?.timings),
    };
    this.fileProgress = { ...this.fileProgress, [entry.requestId]: entry };
    if (entry.status === 'complete' && previous?.status !== 'complete' && !this.localSaveIds.has(entry.requestId)) {
      profileStats.transferCompleted(entry.requestId, entry.direction, entry.total, Boolean(entry.previewOnly));
    }
    if (entry.status === 'active' && entry.peerId && this.host.roomManager) {
      const now = performance.now();
      const last = this.transferRouteChecks.get(entry.requestId);
      if (last === undefined || now - last >= 5000) {
        this.transferRouteChecks.set(entry.requestId, now);
        void this.host.roomManager.getFileTransportDiagnostics(entry.peerId, entry.requestId).then((stats) => {
          const current = this.fileProgress[entry.requestId];
          if (
            !stats ||
            !current ||
            current.status !== 'active' ||
            current.peerId !== entry.peerId ||
            current.nativeDirect !== entry.nativeDirect
          )
            return;
          const previous = current.transport;
          const transport = { ...stats.transport };
          const currentBytes = current.direction === 'send' ? transport.pairBytesSent : transport.pairBytesReceived;
          const previousBytes = current.direction === 'send' ? previous?.pairBytesSent : previous?.pairBytesReceived;
          const elapsedMs =
            transport.pairTimestamp !== undefined && previous?.pairTimestamp !== undefined
              ? transport.pairTimestamp - previous.pairTimestamp
              : 0;
          if (
            currentBytes !== undefined &&
            previousBytes !== undefined &&
            currentBytes >= previousBytes &&
            elapsedMs > 0
          ) {
            transport.pairBytesPerSecond = ((currentBytes - previousBytes) * 1000) / elapsedMs;
          }
          this.fileProgress = {
            ...this.fileProgress,
            [entry.requestId]: {
              ...current,
              connectionType: stats.connectionType,
              rttMs: stats.rttMs,
              transport,
            },
          };
          this.host.notify();
        });
      }
    } else if (entry.status !== 'pending') this.transferRouteChecks.delete(entry.requestId);
    if (entry.status === 'complete' && entry.preview) {
      this.imagePreviews = { ...this.imagePreviews, [entry.messageId]: entry.preview };
      if (previewBytes) this.imagePreviewBytes[entry.messageId] = previewBytes;
    }
    if (entry.status === 'complete' && entry.direction === 'receive' && entry.saved) {
      this.savedDownloads = { ...this.savedDownloads, [entry.messageId]: entry.requestId };
    }
    this.host.notify();
  }

  public clearImagePreviews(): void {
    for (const preview of Object.values(this.imagePreviews)) {
      if (preview.startsWith('blob:')) URL.revokeObjectURL(preview);
    }
    this.imagePreviews = {};
    this.imagePreviewBytes = {};
  }

  public dismissFileProgress(requestId: string): void {
    if (!this.fileProgress[requestId]) return;
    const next = { ...this.fileProgress };
    delete next[requestId];
    this.fileProgress = next;
    this.host.notify();
  }

  public async saveLocalImage(messageId: string, saveAs: boolean, source?: NativeChatFile): Promise<string | null> {
    const message = this.chatMessages.find((item) => item.id === messageId && !item.deletedAt);
    const bytes = this.imagePreviewBytes[messageId];
    if (!message?.file?.isImage || (!bytes && !source)) throw new Error('Image source unavailable');
    const requestId = crypto.randomUUID();
    const selected = await invoke<boolean>('choose_chat_download', {
      id: requestId,
      name: message.file.name,
      size: message.file.size,
      hash: message.file.sha256,
      saveAs,
    });
    if (!selected) return null;
    this.localSaveIds.add(requestId);
    let written = 0;
    this.recordFileProgress({
      requestId,
      messageId,
      direction: 'receive',
      bytes: 0,
      total: message.file.size,
      status: 'active',
      fileName: message.file.name,
      peerName: message.sender,
    });
    try {
      if (!source && bytes.length !== message.file.size) throw new Error('Preview size mismatch');
      for (let offset = 0; offset < message.file.size; offset += CHAT_FILE_CHUNK_BYTES) {
        if (this.cancelledLocalSaves.has(requestId)) throw new Error('Download cancelled');
        let data: string;
        if (source)
          data = await invoke<string>('read_chat_file_chunk', {
            id: source.id,
            offset,
            length: Math.min(CHAT_FILE_CHUNK_BYTES, message.file.size - offset),
          });
        else {
          const chunk = bytes.subarray(offset, offset + CHAT_FILE_CHUNK_BYTES);
          let binary = '';
          for (const byte of chunk) binary += String.fromCharCode(byte);
          data = btoa(binary);
        }
        if (this.cancelledLocalSaves.has(requestId)) throw new Error('Download cancelled');
        written = await invoke<number>('write_chat_download_chunk', { id: requestId, offset, data });
        this.recordFileProgress({
          requestId,
          messageId,
          direction: 'receive',
          bytes: written,
          total: message.file.size,
          status: 'active',
        });
      }
      if (this.cancelledLocalSaves.has(requestId)) throw new Error('Download cancelled');
      await invoke('finish_chat_download', { id: requestId });
      this.recordFileProgress({
        requestId,
        messageId,
        direction: 'receive',
        bytes: message.file.size,
        total: message.file.size,
        status: 'complete',
        saved: true,
      });
      return requestId;
    } catch (error) {
      await invoke('cancel_chat_download', { id: requestId });
      const cancelled = this.cancelledLocalSaves.has(requestId);
      this.recordFileProgress({
        requestId,
        messageId,
        direction: 'receive',
        bytes: written,
        total: message.file.size,
        status: cancelled ? 'cancelled' : 'error',
      });
      if (cancelled) return null;
      throw error;
    } finally {
      this.localSaveIds.delete(requestId);
      this.cancelledLocalSaves.delete(requestId);
    }
  }

  public async answerFileRequest(requestId: string, accept: boolean): Promise<void> {
    this.fileRequests = this.fileRequests.filter((request) => request.requestId !== requestId);
    this.host.notify();
    await this.host.roomManager?.answerFileRequest(requestId, accept);
  }

  public cancelFileTransfer(requestId: string): Promise<void> {
    if (this.localSaveIds.has(requestId)) {
      this.cancelledLocalSaves.add(requestId);
      return Promise.resolve();
    }
    return this.host.roomManager?.cancelFileTransfer(requestId) ?? Promise.resolve();
  }

  public async revealSavedFile(messageId: string, requestId: string): Promise<void> {
    try {
      await invoke('reveal_chat_download', { id: requestId });
    } catch (error) {
      if (this.savedDownloads[messageId] === requestId) {
        const next = { ...this.savedDownloads };
        delete next[messageId];
        this.savedDownloads = next;
        this.host.notify();
      }
      throw error;
    }
  }

  public editChatMessage(id: string, text: string): Promise<boolean> {
    return this.host.roomManager?.editChatMessage(id, text) ?? Promise.resolve(false);
  }

  public deleteChatMessage(id: string): Promise<boolean> {
    return this.host.roomManager?.deleteChatMessage(id) ?? Promise.resolve(false);
  }

  public addSystemChatMessage(text: string, systemType: 'join' | 'leave' | 'info' | 'generic' = 'generic'): void {
    if (this.host.roomManager) {
      void this.host.roomManager
        .sendSystemMessage(text, systemType)
        .catch((error) => console.warn('[Chat] Failed to sign or send system notice:', error));
      return;
    }
    const timestamp = Date.now();
    const msg: ChatMessage = {
      id: `sys_${timestamp}_${Math.random().toString(36).substring(2, 7)}`,
      logicalOrder: nextChatOrder(this.chatMessages, 0, timestamp),
      sender: t('message.f150afd3c599'),
      text,
      timestamp,
      isSystem: true,
      systemType,
    };
    this.chatMessages = [...this.chatMessages, msg];
    this.host.notify();
  }

  /** Merges a received or local chat message, notifying and counting unread when relevant. */
  public receiveMessage(msg: ChatMessage, localPeerId: string): void {
    if (shouldNotifyChat(msg, this.chatMessages, localPeerId)) {
      if (
        shouldPlayChatSound(
          document.hasFocus() && !document.hidden,
          stateStore.isSidebarCollapsed,
          stateStore.sidebarTab,
        )
      ) {
        soundEffects.playMessage();
      }
      roomNotifications.message({ id: msg.authorId ?? '', name: msg.sender }, chatMessagePreview(msg));
      if (stateStore.isSidebarCollapsed || stateStore.sidebarTab !== 'chat') {
        stateStore.set((state) => {
          state.unreadChatMessages += 1;
        });
      }
    }
    this.chatMessages = mergeChatHistory(this.chatMessages, [msg]);
    if (msg.deletedAt && msg.file) {
      this.fileRequests = this.fileRequests.filter((request) => request.messageId !== msg.id);
      const preview = this.imagePreviews[msg.id];
      if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
      // Replace rather than mutate: useRoom consumers compare field identity.
      const { [msg.id]: _removed, ...remainingPreviews } = this.imagePreviews;
      this.imagePreviews = remainingPreviews;
      delete this.imagePreviewBytes[msg.id];
    }
    this.host.notify();
  }

  public receiveHistory(messages: ChatMessage[]): void {
    this.chatMessages = mergeChatHistory(this.chatMessages, messages);
    this.host.notify();
  }

  public addFileRequest(request: FileRequest): void {
    this.fileRequests = [...this.fileRequests, request];
    this.host.notify();
  }

  public removeFileRequest(requestId: string): void {
    this.fileRequests = this.fileRequests.filter((request) => request.requestId !== requestId);
    this.host.notify();
  }

  /** Drops pending requests from a departed peer. */
  public forgetPeer(peerId: string): void {
    this.fileRequests = this.fileRequests.filter((request) => request.peerId !== peerId);
  }

  /** Clears chat and transfer state for a new room; leaving also forgets local save tracking. */
  public reset(leaving: boolean): void {
    roomNotifications.clear();
    this.clearImagePreviews();
    this.chatMessages = [];
    this.fileRequests = [];
    this.fileProgress = {};
    this.transferRates.clear();
    this.transferRouteChecks.clear();
    this.savedDownloads = {};
    this.localFilePreviews = {};
    if (leaving) {
      this.localSaveIds.clear();
      this.cancelledLocalSaves.clear();
    }
  }
}
