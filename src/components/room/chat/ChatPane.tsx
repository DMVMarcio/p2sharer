import { profileImages } from '../../../core/profile/profile_image';
import { profileAction } from '../../common/profile/profile_actions';
import { modalManager } from '../../../hooks/useModal';
import { getLanguage, t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import React, { useState, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useDropdownPresence } from '../../../hooks/presence/useDropdownPresence';
import { useRoom } from '../../../hooks/useRoom';
import { EmojiPicker } from '../../common/emoji/EmojiPicker';
import { EmojiPickerPopover } from '../../common/emoji/EmojiPickerPopover';
import { EmojiComposerInput, type EmojiComposerHandle } from '../../common/emoji/EmojiComposerInput';
import { getEmojiPack, subscribeEmojiPack } from '../../../core/emoji/emoji_preferences';
import { getTransferSpeedUnit, subscribeTransferSpeedUnit } from '../../../core/network/transfer_speed';
import { useEmojiSelectionHighlight } from '../../../hooks/ui/useEmojiSelectionHighlight';
import { useContextMenu } from '../../common/overlays/ContextMenu';
import { Paperclip, Reply, X } from 'lucide-react';
import { useChatFileInput } from '../../../hooks/room/useChatFileInput';
import { ChatFileDropOverlay } from './ChatFileDropOverlay';
import { ChatFileOfferDialog } from './ChatFileOfferDialog';
import { ChatTransferCenter } from './ChatTransferCenter';
import { ChatMessageRow, type ChatRowHandlers } from './ChatMessageRow';
import type { ChatMessage } from '../../../core/types';
import type { FileProgress } from '../../../p2p/chat_file_transfer_types';

const NO_TRANSFERS: FileProgress[] = [];
import { selfId } from '@trystero-p2p/core';
import { showToast } from '../../../hooks/useToast';
import { copyImageToClipboard } from '../../../core/ui/image_clipboard';
import { ChatMentionSuggestions, type MentionCandidate } from './ChatMentionSuggestions';
import { ChatFilterMenu } from './ChatFilterMenu';
import {
  getChatFilters,
  matchesChatFilter,
  resetChatFilters,
  subscribeChatFilters,
} from '../../../core/chat/chat_filters';

let lastChatScrollTop: number | null = null;
let lastChatWasAtBottom = true;

export const ChatPane: React.FC = () => {
  useLocale();
  const openContextMenu = useContextMenu();
  const profileRevision = useSyncExternalStore(profileImages.subscribe, profileImages.snapshot);
  const {
    roomSlots,
    chatMessages,
    sendChatMessage,
    editChatMessage,
    deleteChatMessage,
    offerFile,
    requestFile,
    requestFilePreview,
    cancelFileTransfer,
    fileProgress,
    localFilePreviews,
    imagePreviews,
    savedDownloads,
    revealSavedFile,
    peers,
    username,
    isCreator,
    isRoomAdmin,
  } = useRoom();
  const [inputText, setInputText] = useState('');
  const [pickerTarget, setPickerTarget] = useState<'compose' | 'edit' | null>(null);
  const composePicker = useDropdownPresence(pickerTarget === 'compose' ? true : null);
  const editPicker = useDropdownPresence(pickerTarget === 'edit' ? true : null);
  const [replyToId, setReplyToId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionRange, setMentionRange] = useState<{ from: number; to: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const emojiPack = useSyncExternalStore(subscribeEmojiPack, getEmojiPack);
  const transferSpeedUnit = useSyncExternalStore(subscribeTransferSpeedUnit, getTransferSpeedUnit);
  const chatFilters = useSyncExternalStore(subscribeChatFilters, getChatFilters);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const isInitialMount = useRef(true);
  const inputRef = useRef<EmojiComposerHandle>(null);
  const editRef = useRef<EmojiComposerHandle>(null);
  const editEmojiButtonRef = useRef<HTMLButtonElement>(null);
  const messageRefs = useRef(new Map<string, HTMLDivElement>());
  const composerRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const { selectedFile, dragging, close: closeFile, markOffered, pickFile } = useChatFileInput(paneRef);
  useEmojiSelectionHighlight(paneRef);

  const mentionCandidates = React.useMemo(() => {
    const list: MentionCandidate[] = [];
    const seen = new Set<string>();
    for (const p of peers ?? []) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      const slot = (roomSlots ?? []).find((s) => s.peerId === p.id);
      list.push({
        peerId: p.id,
        name: p.username,
        color: slot?.color ?? profileImages.color(p.id),
        isHost: p.isCreator,
        isAdmin: p.isAdmin && !p.isCreator,
        isLocal: false,
      });
    }
    if (!seen.has(selfId)) {
      list.push({
        peerId: selfId,
        name: username || '',
        color: (roomSlots ?? []).find((s) => s.isLocal)?.color ?? profileImages.color('local', true),
        isHost: isCreator,
        isAdmin: isRoomAdmin && !isCreator,
        isLocal: true,
      });
    }
    return list;
  }, [peers, roomSlots, username, isCreator, isRoomAdmin]);

  const filteredMentionCandidates = React.useMemo(() => {
    if (mentionQuery === null || mentionDismissed) return [];
    const q = mentionQuery.toLowerCase();
    if (!q) return mentionCandidates;
    return mentionCandidates
      .filter((c) => c.name.toLowerCase().includes(q))
      .sort((a, b) => {
        const aStarts = a.name.toLowerCase().startsWith(q);
        const bStarts = b.name.toLowerCase().startsWith(q);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;
        return a.name.localeCompare(b.name);
      });
  }, [mentionCandidates, mentionQuery, mentionDismissed]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mentionQuery]);

  const handleMentionSelect = React.useCallback(
    (candidate: MentionCandidate) => {
      if (!mentionRange) return;
      inputRef.current?.replaceRange(mentionRange, `@${candidate.name} `);
      setMentionQuery(null);
      setMentionRange(null);
      setMentionDismissed(false);
    },
    [mentionRange],
  );

  const handleMentionKeyDown = React.useCallback(
    (key: 'ArrowUp' | 'ArrowDown' | 'Enter' | 'Tab' | 'Escape'): boolean => {
      if (filteredMentionCandidates.length === 0) return false;
      if (key === 'ArrowDown') {
        setMentionIndex((i) => (i + 1) % filteredMentionCandidates.length);
        return true;
      }
      if (key === 'ArrowUp') {
        setMentionIndex((i) => (i - 1 + filteredMentionCandidates.length) % filteredMentionCandidates.length);
        return true;
      }
      if (key === 'Enter' || key === 'Tab') {
        const candidate = filteredMentionCandidates[mentionIndex];
        if (candidate) {
          handleMentionSelect(candidate);
          return true;
        }
      }
      if (key === 'Escape') {
        setMentionDismissed(true);
        return true;
      }
      return false;
    },
    [filteredMentionCandidates, mentionIndex, handleMentionSelect],
  );

  const nonDeletedMessages = chatMessages.filter((message) => !message.deletedAt);
  const visibleMessages = nonDeletedMessages.filter((message) => matchesChatFilter(message, chatFilters));
  const latestMessageId = chatMessages[chatMessages.length - 1]?.id;
  const replyMessage = chatMessages.find((message) => message.id === replyToId && !message.deletedAt);

  useLayoutEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    if (lastChatScrollTop !== null && !lastChatWasAtBottom) {
      container.scrollTop = lastChatScrollTop;
    } else {
      container.scrollTop = container.scrollHeight;
    }
  }, []);

  const handleMessagesScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    lastChatScrollTop = el.scrollTop;
    lastChatWasAtBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      return;
    }
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [latestMessageId]);

  const jumpToMessage = (id: string) => {
    const target = messageRefs.current.get(id);
    if (!target) {
      showToast(t('message.9065177c7d89'));
      return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedId(id);
    window.setTimeout(() => setHighlightedId((current) => (current === id ? null : current)), 1800);
  };

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!composerRef.current?.contains(event.target as Node)) {
        setMentionDismissed(true);
      }
      if (!pickerTarget) return;
      if (
        !composerRef.current?.contains(event.target as Node) &&
        !(event.target as Element).closest('.emoji-picker-popover') &&
        !(event.target as Element).closest('.chat-msg-edit-emoji')
      )
        setPickerTarget(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPickerTarget(null);
        setMentionDismissed(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pickerTarget]);

  const insertEmoji = (emoji: string) => {
    (pickerTarget === 'edit' ? editRef : inputRef).current?.insertEmoji(emoji);
  };

  const sendMessage = () => {
    const composer = inputRef.current;
    if (!composer?.hasText()) return;
    sendChatMessage(composer.getMarkdown(), replyMessage?.id);
    setInputText('');
    setReplyToId(null);
    setPickerTarget(null);
    setMentionQuery(null);
    setMentionRange(null);
    setMentionDismissed(false);
  };

  const saveEdit = async (id: string) => {
    const content = editRef.current?.getMarkdown() ?? editDraft;
    if (!content.trim()) {
      showToast(t('message.31233377e60e'));
      return;
    }
    if (!(await editChatMessage(id, content))) {
      showToast(t('message.c3ad01e4bc4e'), 3500, 'error');
      return;
    }
    setEditingId(null);
    setPickerTarget(null);
  };

  const copyText = (text: string) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => showToast(t('message.6f569a9bd431'), 3500, 'success'))
      .catch(() => showToast(t('message.c871a73a0bce'), 3500, 'error'));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendMessage();
  };

  const startDownload = (messageId: string, saveAs: boolean) => {
    void requestFile(messageId, saveAs).catch((error) => {
      console.warn('[Files] Could not save download:', error);
      showToast(t('message.fa6c1d18a7c8'), 3500, 'error');
    });
  };
  const revealDownload = (messageId: string, requestId: string) => {
    void revealSavedFile(messageId, requestId).catch(() => showToast(t('message.bf86d73f16f0')));
  };

  const language = getLanguage();
  const messagesById = React.useMemo(
    () => new Map(chatMessages.map((message) => [message.id, message])),
    [chatMessages],
  );
  const transfersByMessage = React.useMemo(() => {
    const grouped = new Map<string, FileProgress[]>();
    for (const transfer of Object.values(fileProgress)) {
      const list = grouped.get(transfer.messageId);
      if (list) list.push(transfer);
      else grouped.set(transfer.messageId, [transfer]);
    }
    return grouped;
  }, [fileProgress]);
  const authorColor = (msg: ChatMessage) =>
    roomSlots.find(
      (slot) => (slot.ownerPeerId ?? slot.peerId) === msg.authorId || (msg.authorId === selfId && slot.isLocal),
    )?.color;

  // Rows are memoized; they call through this ref so their handlers never change identity.
  const latest = useRef({
    copyText,
    startDownload,
    revealDownload,
    jumpToMessage,
    saveEdit,
    deleteChatMessage,
    requestFilePreview,
    cancelFileTransfer,
    openContextMenu,
    editingId,
  });
  latest.current = {
    copyText,
    startDownload,
    revealDownload,
    jumpToMessage,
    saveEdit,
    deleteChatMessage,
    requestFilePreview,
    cancelFileTransfer,
    openContextMenu,
    editingId,
  };
  const rowHandlers = React.useMemo<ChatRowHandlers>(() => {
    const profileTarget = (msg: ChatMessage, color: string | undefined) => ({
      peerId: msg.authorId ?? '',
      name: msg.sender,
      isLocal: msg.authorId === selfId,
      color: color ?? profileImages.color(msg.authorId ?? '', msg.authorId === selfId),
    });
    return {
      reply: (id) => {
        setReplyToId(id);
        inputRef.current?.focus();
      },
      copyText: (text) => latest.current.copyText(text),
      copyImage: (url) => {
        void copyImageToClipboard(url);
      },
      edit: (msg) => {
        setEditingId(msg.id);
        setEditDraft(msg.text);
        setPickerTarget(null);
      },
      remove: (id) => {
        void latest.current.deleteChatMessage(id).then((deleted) => {
          if (!deleted) showToast(t('message.18d60be566e6'), 3500, 'error');
        });
        if (latest.current.editingId === id) setEditingId(null);
        setPickerTarget(null);
      },
      download: (id, saveAs) => latest.current.startDownload(id, saveAs),
      reveal: (messageId, requestId) => latest.current.revealDownload(messageId, requestId),
      preview: (id) => {
        void latest.current.requestFilePreview(id).catch(() => showToast(t('message.c843237cc8ed')));
      },
      cancel: (transferId) => {
        void latest.current.cancelFileTransfer(transferId);
      },
      jump: (id) => latest.current.jumpToMessage(id),
      openMenu: (event, actions) => latest.current.openContextMenu(event, actions),
      openProfile: (msg, color) => modalManager.openProfile(profileTarget(msg, color)),
      profileMenu: (msg, color) => [profileAction(profileTarget(msg, color))],
      register: (id, element) => {
        if (element) messageRefs.current.set(id, element);
        else messageRefs.current.delete(id);
      },
      setEditDraft,
      saveEdit: (id) => {
        void latest.current.saveEdit(id);
      },
      cancelEdit: () => {
        setEditingId(null);
        setPickerTarget(null);
      },
      toggleEditPicker: () => setPickerTarget((current) => (current === 'edit' ? null : 'edit')),
    };
  }, []);

  return (
    <div className="sidebar-tab-content active" id="tab-content-chat" ref={paneRef}>
      {dragging && <ChatFileDropOverlay />}
      <div
        className="chat-messages-container"
        id="chat-messages-container"
        ref={messagesContainerRef}
        onScroll={handleMessagesScroll}
      >
        {visibleMessages.length === 0 && nonDeletedMessages.length > 0 && (
          <div className="chat-filter-empty">
            <span>{t('chat.filter.empty')}</span>
            <button type="button" className="btn btn-sm btn-outline" onClick={() => resetChatFilters()}>
              {t('chat.filter.showAll')}
            </button>
          </div>
        )}
        {visibleMessages.map((msg) => (
          <ChatMessageRow
            key={msg.id}
            message={msg}
            repliedMessage={msg.replyTo ? messagesById.get(msg.replyTo.id) : undefined}
            language={language}
            authorColor={authorColor(msg)}
            highlighted={highlightedId === msg.id}
            editing={
              editingId === msg.id
                ? {
                    draft: editDraft,
                    pickerOpen: pickerTarget === 'edit',
                    inputRef: editRef,
                    emojiButtonRef: editEmojiButtonRef,
                  }
                : null
            }
            transfers={transfersByMessage.get(msg.id) ?? NO_TRANSFERS}
            preview={localFilePreviews[msg.id] ?? imagePreviews[msg.id]}
            savedRequestId={savedDownloads[msg.id]}
            emojiPack={emojiPack}
            speedUnit={transferSpeedUnit}
            profileRevision={profileRevision}
            handlers={rowHandlers}
          />
        ))}
        <div ref={messagesEndRef} />
      </div>

      <div className="chat-composer" ref={composerRef}>
        {filteredMentionCandidates.length > 0 && !mentionDismissed && (
          <ChatMentionSuggestions
            candidates={filteredMentionCandidates}
            selectedIndex={mentionIndex}
            onSelect={handleMentionSelect}
          />
        )}
        {composePicker.value && <EmojiPicker pack={emojiPack} onSelect={insertEmoji} closing={composePicker.closing} />}
        {replyMessage && (
          <div className="chat-composer-reply">
            <Reply size={15} />
            <div>
              <strong>
                {t('message.7f5995965115')} {replyMessage.sender}
              </strong>
              <span>{replyMessage.text}</span>
            </div>
            <button type="button" aria-label={t('message.c0ec9adf7f1d')} onClick={() => setReplyToId(null)}>
              <X size={16} />
            </button>
          </div>
        )}
        <form autoComplete="off" className="chat-input-bar" id="chat-input-form" onSubmit={handleSubmit}>
          <EmojiComposerInput
            ref={inputRef}
            value={inputText}
            pack={emojiPack}
            onChange={setInputText}
            onSend={sendMessage}
            mentionActive={filteredMentionCandidates.length > 0 && !mentionDismissed}
            onMentionQueryChange={(query, range) => {
              setMentionQuery(query);
              setMentionRange(range);
              if (query !== null) setMentionDismissed(false);
            }}
            onMentionKeyDown={handleMentionKeyDown}
          />
          <div className="chat-input-actions">
            <div className="chat-input-actions-left">
              <button
                type="button"
                className={`btn-chat-emoji ${pickerTarget === 'compose' ? 'active' : ''}`}
                aria-label={t('message.393abe74ad54')}
                aria-expanded={pickerTarget === 'compose'}
                onClick={() => setPickerTarget((current) => (current === 'compose' ? null : 'compose'))}
              >
                <svg
                  width="19"
                  height="19"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="10" />
                  <path d="M8 14s1.5 2 4 2 4-2 4-2" />
                  <path d="M9 9h.01M15 9h.01" strokeWidth="2.5" />
                </svg>
              </button>
              <button
                type="button"
                className="btn-chat-emoji"
                aria-label={t('message.0176661d7e81')}
                onClick={() => void pickFile()}
              >
                <Paperclip size={18} />
              </button>
              <ChatFilterMenu filters={chatFilters} />
            </div>
            <ChatTransferCenter />
            <button type="submit" className="btn-chat-send" aria-label={t('message.c45497103c0e')}>
              <svg
                width="16"
                height="16"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="22" x2="11" y1="2" y2="13" />
                <polygon points="22 2 15 22 11 13 2 9 22 2" />
              </svg>
            </button>
          </div>
        </form>
      </div>
      {editPicker.value && (
        <EmojiPickerPopover
          anchor={editEmojiButtonRef.current}
          pack={emojiPack}
          onSelect={insertEmoji}
          closing={editPicker.closing}
        />
      )}
      {selectedFile && (
        <ChatFileOfferDialog
          key={selectedFile.id}
          file={selectedFile}
          onClose={closeFile}
          onOffer={async (name, autoAccept, hash) => {
            await offerFile({ ...selectedFile, hash }, name, autoAccept);
            markOffered();
          }}
        />
      )}
    </div>
  );
};
