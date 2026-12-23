import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { MessageSquare, X } from 'lucide-react';
import React, { useState } from 'react';
import type { BusinessChatMessage, BusinessParticipant } from '../../../services/business_media_transport';
import { TooltipButton } from '../../common/overlays/TooltipButton';
import { UnreadChatBadge } from '../../room/chat/UnreadChatBadge';
import { BusinessRoomChat } from './BusinessRoomChat';
import { BusinessRoomPeople } from './BusinessRoomPeople';
import type { useBusinessRoomHost } from './useBusinessRoomHost';

interface BusinessRoomSidebarProps {
  participants: BusinessParticipant[];
  messages: BusinessChatMessage[];
  host: ReturnType<typeof useBusinessRoomHost> | null;
  onSendChat: (text: string) => Promise<boolean>;
}

export const BusinessRoomSidebar: React.FC<BusinessRoomSidebarProps> = ({
  participants,
  messages,
  host,
  onSendChat,
}) => {
  useLocale();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'chat' | 'people'>('chat');
  const [readCount, setReadCount] = useState(0);

  const readingChat = open && tab === 'chat';
  if (readingChat && readCount !== messages.length) setReadCount(messages.length);
  const unread = readingChat ? 0 : messages.slice(readCount).filter((message) => !message.isLocal).length;
  const waiting = host?.admissions.length ?? 0;

  const toggle = () => {
    if (!open && waiting > 0) setTab('people');
    setOpen(!open);
  };

  return (
    <>
      <div className="room-chat-fab-wrap">
        <TooltipButton
          tooltip={t(open ? 'business.room.close' : 'business.room.chat')}
          className="room-chat-fab"
          aria-expanded={open}
          onClick={toggle}
        >
          <MessageSquare size={20} />
          {!open && <UnreadChatBadge count={unread + waiting} />}
        </TooltipButton>
      </div>

      <aside className={`room-sidebar is-floating${open ? '' : ' collapsed'}`} aria-label={t('business.room.chat')}>
        <div className="floating-chat-header">
          <div className="business-room-tabs" role="tablist">
            {(['chat', 'people'] as const).map((id) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`business-room-tab${tab === id ? ' is-active' : ''}`}
                onClick={() => setTab(id)}
              >
                {t(`business.room.${id}`)}
                {tab !== id && <UnreadChatBadge count={id === 'chat' ? unread : waiting} />}
              </button>
            ))}
          </div>
          <div className="floating-chat-actions">
            <TooltipButton
              tooltip={t('business.room.close')}
              className="btn-icon-header"
              onClick={() => setOpen(false)}
            >
              <X size={16} />
            </TooltipButton>
          </div>
        </div>
        {tab === 'chat' ? (
          <BusinessRoomChat messages={messages} onSend={onSendChat} />
        ) : (
          <BusinessRoomPeople participants={participants} host={host} />
        )}
      </aside>
    </>
  );
};
