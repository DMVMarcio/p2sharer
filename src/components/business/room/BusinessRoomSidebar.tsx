import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { X } from 'lucide-react';
import React, { type RefObject } from 'react';
import { useChatOutsideDismiss } from '../../../hooks/room/useChatOutsideDismiss';
import { usePanelSize } from '../../../hooks/ui/usePanelSize';
import type { BusinessChatMessage, BusinessParticipant } from '../../../services/business_media_transport';
import { AppIcon } from '../../common/AppIcon';
import { ContentTransition } from '../../common/ContentTransition';
import { TooltipButton } from '../../common/overlays/TooltipButton';
import { PanelResizeHandle } from '../../common/PanelResizeHandle';
import { ProfileAvatar } from '../../common/profile/ProfileAvatar';
import { UnreadChatBadge } from '../../room/chat/UnreadChatBadge';
import { BusinessRoomChat } from './BusinessRoomChat';
import { BusinessRoomPeople } from './BusinessRoomPeople';
import { participantColor } from '../../../core/profile/participant_color';
import type { useBusinessRoomHost } from './useBusinessRoomHost';

interface BusinessRoomSidebarProps {
  layoutRef: RefObject<HTMLElement | null>;
  docked: boolean;
  open: boolean;
  activeTab: 'chat' | 'participants';
  unreadChat: number;
  waitingCount: number;
  participants: BusinessParticipant[];
  volumes: Record<string, number>;
  messages: BusinessChatMessage[];
  host: ReturnType<typeof useBusinessRoomHost> | null;
  onSelectTab: (tab: 'chat' | 'participants') => void;
  onSetVolume: (identity: string, volume: number) => void;
  onToggleDocked: () => void;
  onClose: () => void;
  onSendChat: (text: string) => Promise<boolean>;
}

/** Official P2Sharer floating/dockable room sidebar shell wired to Business room chat and moderation. */
export const BusinessRoomSidebar: React.FC<BusinessRoomSidebarProps> = ({
  layoutRef,
  docked,
  open,
  activeTab,
  unreadChat,
  waitingCount,
  participants,
  volumes,
  messages,
  host,
  onSelectTab,
  onSetVolume,
  onToggleDocked,
  onClose,
  onSendChat,
}) => {
  useLocale();
  const width = usePanelSize(layoutRef, 'width', 'p2sharer_sidebar_width', 350, 260, docked ? 240 : 40);
  const height = usePanelSize(layoutRef, 'height', 'p2sharer_chat_height', 500, 260, 102, !docked);
  useChatOutsideDismiss(!docked && open, onClose);

  return (
    <aside
      className={`room-sidebar ${docked ? 'is-docked' : 'is-floating'} ${!open ? 'collapsed' : ''}`}
      id="room-sidebar"
      style={
        { '--room-sidebar-width': `${width.size}px`, '--room-chat-height': `${height.size}px` } as React.CSSProperties
      }
      inert={!open}
      aria-hidden={!open}
    >
      <PanelResizeHandle axis="width" label={t('layout.resizeChat')} controls="room-sidebar" {...width} />
      {!docked && (
        <PanelResizeHandle axis="height" label={t('layout.resizeChatHeight')} controls="room-sidebar" {...height} />
      )}

      <div className="sidebar-tabs floating-chat-header">
        <button
          type="button"
          className={`tab-btn floating-chat-title-btn ${activeTab === 'chat' ? 'active' : ''}`}
          id="tab-btn-chat"
          onClick={() => onSelectTab('chat')}
        >
          <span>{t('message.2c21c154f25e')}</span>
          <UnreadChatBadge count={unreadChat} />
        </button>

        <button
          type="button"
          className={`tab-btn floating-chat-people-btn ${activeTab === 'participants' ? 'active' : ''}`}
          id="tab-btn-participants"
          onClick={() => onSelectTab(activeTab === 'participants' ? 'chat' : 'participants')}
          aria-label={t('common.people')}
          aria-pressed={activeTab === 'participants'}
        >
          <span className="floating-chat-avatars" aria-hidden="true">
            {participants.slice(0, 4).map((person) => (
              <ProfileAvatar
                key={person.identity}
                peerId={person.identity}
                name={person.name}
                color={participantColor(person.identity)}
                isLocal={person.isLocal}
                className="floating-chat-avatar"
              />
            ))}
          </span>
          <span className="floating-chat-people-count" id="count-participants">
            {participants.length}
          </span>
          {waitingCount > 0 ? (
            <UnreadChatBadge count={waitingCount} />
          ) : (
            <span className="floating-chat-online-dot" aria-hidden="true" />
          )}
        </button>

        <div className="floating-chat-actions">
          <TooltipButton
            tooltip={docked ? t('layout.floatChat') : t('layout.dockChat')}
            aria-label={docked ? t('layout.floatChat') : t('layout.dockChat')}
            className="btn-icon-header header-room-inline-icon chat-dock-toggle"
            onClick={onToggleDocked}
          >
            <AppIcon name={docked ? 'panel-floating' : 'panel-docked'} size={15} />
          </TooltipButton>
          <TooltipButton
            tooltip={t('message.182641374267')}
            aria-label={t('message.182641374267')}
            className="btn-icon-header header-room-inline-icon chat-panel-close"
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </TooltipButton>
        </div>
      </div>

      <ContentTransition value={activeTab} className="content-transition-fill">
        {(tab) =>
          tab === 'chat' ? (
            <BusinessRoomChat messages={messages} onSend={onSendChat} />
          ) : (
            <BusinessRoomPeople participants={participants} volumes={volumes} onSetVolume={onSetVolume} host={host} />
          )
        }
      </ContentTransition>
    </aside>
  );
};
