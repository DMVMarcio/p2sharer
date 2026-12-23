import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Send } from 'lucide-react';
import React, { useEffect, useRef, useState, type FormEvent } from 'react';
import type { BusinessChatMessage } from '../../../services/business_media_transport';

interface BusinessRoomChatProps {
  messages: BusinessChatMessage[];
  /** Resolves to false when the message did not leave, so the text can be kept. */
  onSend: (text: string) => Promise<boolean>;
}

export const BusinessRoomChat: React.FC<BusinessRoomChatProps> = ({ messages, onSend }) => {
  useLocale();
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [messages.length]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (text && (await onSend(text))) setDraft('');
  };

  return (
    <div className="business-chat-pane">
      <div className="business-chat-messages" ref={listRef}>
        {messages.length === 0 ? (
          <div className="saved-rooms-empty">
            <p>{t('business.room.emptyChat')}</p>
          </div>
        ) : (
          messages.map((message) => (
            <div key={message.id} className={`business-chat-row${message.isLocal ? ' is-self' : ''}`}>
              <div className="business-chat-row-meta">
                <strong>{message.senderName}</strong>
                <time>
                  {new Date(message.sentAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </time>
              </div>
              <p>{message.text}</p>
            </div>
          ))
        )}
      </div>
      <form className="business-chat-composer" onSubmit={(event) => void submit(event)} autoComplete="off">
        <input
          type="text"
          autoComplete="off"
          className="text-input text-input-sm"
          maxLength={4000}
          placeholder={t('business.room.message')}
          aria-label={t('business.room.message')}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" className="btn btn-primary btn-sm" aria-label={t('business.room.send')}>
          <Send size={14} />
        </button>
      </form>
    </div>
  );
};
