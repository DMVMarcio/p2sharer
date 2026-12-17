import React, { useRef, type RefObject } from 'react';
import { selfId } from '@trystero-p2p/core';
import { Smile } from 'lucide-react';
import { t } from '../../../i18n';
import { profileImages } from '../../../core/profile/profile_image';
import type { ChatMessage } from '../../../core/types';
import type { FileProgress } from '../../../p2p/chat_file_transfer_types';
import type { TransferSpeedUnit } from '../../../core/network/transfer_speed';
import type { EmojiPack } from '../../../core/emoji/emoji_preferences';
import { Nickname } from '../../common/profile/Nickname';
import { ProfileAvatar } from '../../common/profile/ProfileAvatar';
import { ChatMessageContent } from '../../common/ChatMessageContent';
import { EmojiComposerInput, type EmojiComposerHandle } from '../../common/emoji/EmojiComposerInput';
import { isContextMenuEditor, type ContextMenuAction } from '../../common/overlays/ContextMenu';
import { SystemNoticeIcon } from './SystemNoticeIcon';
import { SystemNoticeText } from './SystemNoticeText';
import { ChatMessageMenu } from './ChatMessageMenu';
import { getChatMessageActions, type ChatMessageActionsProps } from './chat_message_actions';
import { EditedMessageMarker } from './EditedMessageMarker';
import { ChatFileAttachment, type ChatFileAttachmentHandle } from './ChatFileAttachment';

/** Stable callbacks shared by every row; the pane keeps them pointing at its latest state. */
export interface ChatRowHandlers {
  reply: (id: string) => void;
  copyText: (text: string) => void;
  copyImage: (url: string) => void;
  copyHash: (hash: string) => void;
  edit: (message: ChatMessage) => void;
  remove: (id: string) => void;
  download: (id: string, saveAs: boolean) => void;
  reveal: (messageId: string, requestId: string) => void;
  preview: (id: string) => void;
  cancel: (transferId: string) => void;
  jump: (id: string) => void;
  openMenu: (event: React.MouseEvent, actions: ContextMenuAction[]) => void;
  openProfile: (message: ChatMessage, color: string | undefined) => void;
  profileMenu: (message: ChatMessage, color: string | undefined) => ContextMenuAction[];
  register: (id: string, element: HTMLDivElement | null) => void;
  setEditDraft: (draft: string) => void;
  saveEdit: (id: string) => void;
  cancelEdit: () => void;
  toggleEditPicker: () => void;
}

/** Present only on the row being edited, so the other rows keep their memoized output. */
export interface ChatRowEditing {
  draft: string;
  pickerOpen: boolean;
  inputRef: RefObject<EmojiComposerHandle | null>;
  emojiButtonRef: RefObject<HTMLButtonElement | null>;
}

interface Props {
  message: ChatMessage;
  repliedMessage?: ChatMessage;
  language: string;
  authorColor?: string;
  highlighted: boolean;
  editing: ChatRowEditing | null;
  transfers: FileProgress[];
  preview?: string;
  savedRequestId?: string;
  emojiPack: EmojiPack;
  speedUnit: TransferSpeedUnit;
  /** Profile image revision: colors derived from profiles refresh when it changes. */
  profileRevision: number;
  handlers: ChatRowHandlers;
}

/**
 * One chat message. Memoized: typing in the composer or a new message re-renders only the
 * rows whose own data changed instead of the whole history.
 */
export const ChatMessageRow = React.memo(function ChatMessageRow({
  message: msg,
  repliedMessage,
  language,
  authorColor,
  highlighted,
  editing,
  transfers,
  preview,
  savedRequestId,
  emojiPack,
  speedUnit,
  handlers,
}: Props) {
  const attachmentRef = useRef<ChatFileAttachmentHandle>(null);
  const timeStr = new Date(msg.timestamp).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });

  if (msg.isSystem || msg.sender === 'Sistema') {
    const systemType = msg.systemType || 'generic';
    return (
      <div className={`chat-system-msg chat-system-${systemType}`} data-system-type={systemType}>
        <div className="chat-system-content">
          <SystemNoticeIcon type={systemType} />
          <span className="chat-sys-text">
            <SystemNoticeText message={msg} />
          </span>
          <time className="chat-sys-time" dateTime={new Date(msg.timestamp).toISOString()}>
            {timeStr}
          </time>
        </div>
      </div>
    );
  }

  const own = msg.authorId === selfId;
  const fileTransfer = msg.file ? transfers.find((transfer) => transfer.preview) : undefined;
  const imagePreview = msg.file?.isImage ? (preview ?? fileTransfer?.preview) : undefined;
  const color = authorColor ?? profileImages.color(msg.authorId ?? '', own);
  const messageActions: ChatMessageActionsProps = {
    own,
    onReply: () => handlers.reply(msg.id),
    onCopy: () => handlers.copyText(msg.text),
    onCopyImage: imagePreview ? () => handlers.copyImage(imagePreview) : undefined,
    onEdit: () => handlers.edit(msg),
    onDelete: () => handlers.remove(msg.id),
    isFile: Boolean(msg.file),
    // A visible image has no file row below it, so its file actions live in the menu.
    onSave: imagePreview ? () => attachmentRef.current?.download(false) : undefined,
    onSaveAs: () => attachmentRef.current?.download(true),
    onCopyHash: imagePreview && msg.file?.sha256 ? () => handlers.copyHash(msg.file!.sha256) : undefined,
  };

  return (
    <div
      onContextMenu={(event) => {
        if (!isContextMenuEditor(event.target)) handlers.openMenu(event, getChatMessageActions(messageActions));
      }}
      className={`chat-msg ${own ? 'is-own' : ''} ${highlighted ? 'chat-msg-highlighted' : ''}`}
      ref={(element) => handlers.register(msg.id, element)}
    >
      <div
        className="chat-msg-header"
        onContextMenu={(event) => {
          if (!(event.target instanceof Element) || !event.target.closest('.profile-identity-button')) return;
          event.stopPropagation();
          handlers.openMenu(event, handlers.profileMenu(msg, authorColor));
        }}
      >
        <button
          type="button"
          className="profile-identity-button"
          aria-label={t('profile.viewName', { name: msg.sender })}
          onClick={() => handlers.openProfile(msg, authorColor)}
        >
          <ProfileAvatar
            peerId={msg.authorId ?? ''}
            name={msg.sender}
            isLocal={own}
            color={color}
            className="chat-msg-avatar"
          />
          <span className="chat-msg-sender">
            <Nickname
              name={msg.sender}
              peerId={msg.authorId}
              isLocal={own}
              defaultColor={profileImages.background(msg.authorId ?? '', own, authorColor)}
            />
          </span>
        </button>
        {msg.isHost && <span className="badge-host">{t('common.hostBadge')}</span>}
        {msg.editedAt && <EditedMessageMarker editedAt={msg.editedAt} />}
        <ChatMessageMenu {...messageActions} />
      </div>
      <div className="chat-msg-bubble-row">
        <div className={`chat-msg-bubble${imagePreview ? ' chat-msg-image' : msg.file ? '' : ' chat-msg-text'}`}>
          {msg.replyTo && !repliedMessage?.deletedAt && (
            <button type="button" className="chat-msg-reply" onClick={() => handlers.jump(msg.replyTo!.id)}>
              <span>{msg.replyTo.sender}</span>
              <span>{repliedMessage?.text ?? msg.replyTo.text}</span>
            </button>
          )}
          {editing ? (
            <div className="chat-msg-edit">
              <EmojiComposerInput
                id={`chat-edit-${msg.id}`}
                ref={editing.inputRef}
                value={editing.draft}
                pack={emojiPack}
                onChange={handlers.setEditDraft}
                onSend={() => handlers.saveEdit(msg.id)}
              />
              <div className="chat-msg-edit-actions">
                <button
                  ref={editing.emojiButtonRef}
                  type="button"
                  className={`chat-msg-edit-emoji ${editing.pickerOpen ? 'active' : ''}`}
                  aria-label={t('message.393abe74ad54')}
                  aria-expanded={editing.pickerOpen}
                  onClick={handlers.toggleEditPicker}
                >
                  <Smile size={15} />
                </button>
                <button type="button" onClick={handlers.cancelEdit}>
                  {t('message.bb9dbb406dcb')}
                </button>
                <button type="button" onClick={() => handlers.saveEdit(msg.id)}>
                  {t('message.aef7cd5b2081')}
                </button>
              </div>
            </div>
          ) : msg.file ? (
            <ChatFileAttachment
              ref={attachmentRef}
              message={msg}
              speedUnit={speedUnit}
              transfers={transfers}
              preview={imagePreview}
              savedRequestId={savedRequestId}
              onRequest={(saveAs) => handlers.download(msg.id, saveAs)}
              onPreview={() => handlers.preview(msg.id)}
              onCancel={handlers.cancel}
              onReveal={(id) => handlers.reveal(msg.id, id)}
            />
          ) : (
            <ChatMessageContent text={msg.text} pack={emojiPack} />
          )}
        </div>
        <span className="chat-msg-time">{timeStr}</span>
      </div>
    </div>
  );
});
