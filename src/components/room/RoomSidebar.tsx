import { ContentTransition } from '../common/ContentTransition';
import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import React, { useMemo, type RefObject } from 'react';
import { X } from 'lucide-react';
import { selfId } from '@trystero-p2p/core';
import { stateStore } from '../../core/state_store';
import { UnreadChatBadge } from './chat/UnreadChatBadge';
import { useRoom } from '../../hooks/useRoom';
import { ChatPane } from './chat/ChatPane';
import { ParticipantsPane } from './ParticipantsPane';
import { ProfileAvatar } from '../common/profile/ProfileAvatar';
import { profileImages } from '../../core/profile/profile_image';
import { useChatOutsideDismiss } from '../../hooks/room/useChatOutsideDismiss';
import { usePanelSize } from '../../hooks/ui/usePanelSize';
import { PanelResizeHandle } from '../common/PanelResizeHandle';
import { AppIcon } from '../common/AppIcon';
import { TooltipButton } from '../common/overlays/TooltipButton';

interface Props {
  layoutRef: RefObject<HTMLElement | null>;
  docked: boolean;
}

const minimizeChat = () =>
  stateStore.set((state) => {
    state.isSidebarCollapsed = true;
  });

export const RoomSidebar: React.FC<Props> = ({ layoutRef, docked }) => {
  useLocale();
  const {
    isSidebarCollapsed,
    toggleSidebar,
    peers,
    roomSlots,
    username,
    sidebarTab: activeTab,
    unreadChatMessages,
  } = useRoom();
  const width = usePanelSize(layoutRef, 'width', 'p2sharer_sidebar_width', 350, 260, docked ? 240 : 40);
  const height = usePanelSize(layoutRef, 'height', 'p2sharer_chat_height', 500, 260, 102, !docked);
  useChatOutsideDismiss(!docked && !isSidebarCollapsed, minimizeChat);
  const toggleDocked = () => {
    localStorage.setItem('p2sharer_chat_docked', String(!docked));
    stateStore.set((state) => {
      state.isChatDocked = !docked;
    });
  };
  const setActiveTab = (tab: 'chat' | 'participants') =>
    stateStore.set((state) => {
      state.sidebarTab = tab;
      if (tab === 'chat' && !state.isSidebarCollapsed) state.unreadChatMessages = 0;
    });

  const totalParticipants = peers.length + 1;

  const participantAvatars = useMemo(() => {
    const localSlot = roomSlots.find((s) => s.isLocal);
    const list = [
      {
        id: selfId,
        name: username || t('home.defaultUser'),
        color: localSlot?.color ?? profileImages.color('local', true) ?? '#06b6d4',
        imageUrl: profileImages.url('local', true),
      },
      ...peers.map((peer) => {
        const slot = roomSlots.find((s) => s.peerId === peer.id);
        return {
          id: peer.id,
          name: peer.username,
          color: slot?.color ?? profileImages.color(peer.id) ?? '#06b6d4',
          imageUrl: profileImages.url(peer.id),
        };
      }),
    ];
    return list;
  }, [peers, roomSlots, username]);

  return (
    <aside
      className={`room-sidebar ${docked ? 'is-docked' : 'is-floating'} ${isSidebarCollapsed ? 'collapsed' : ''}`}
      id="room-sidebar"
      style={
        { '--room-sidebar-width': `${width.size}px`, '--room-chat-height': `${height.size}px` } as React.CSSProperties
      }
      inert={isSidebarCollapsed}
      aria-hidden={isSidebarCollapsed}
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
          onClick={() => setActiveTab('chat')}
        >
          <span>{t('message.2c21c154f25e')}</span>
          <UnreadChatBadge count={unreadChatMessages} />
        </button>
        <button
          type="button"
          className={`tab-btn floating-chat-people-btn ${activeTab === 'participants' ? 'active' : ''}`}
          id="tab-btn-participants"
          onClick={() => setActiveTab(activeTab === 'participants' ? 'chat' : 'participants')}
          aria-label={t('common.people')}
          aria-pressed={activeTab === 'participants'}
        >
          <span className="floating-chat-avatars" aria-hidden="true">
            {participantAvatars.slice(0, 4).map((person) => (
              <ProfileAvatar
                key={person.id}
                peerId={person.id}
                name={person.name}
                color={person.color}
                imageUrl={person.imageUrl}
                className="floating-chat-avatar"
              />
            ))}
          </span>
          <span className="floating-chat-people-count" id="count-participants">
            {totalParticipants}
          </span>
          <span className="floating-chat-online-dot" aria-hidden="true" />
        </button>
        <div className="floating-chat-actions">
          <TooltipButton
            tooltip={docked ? t('layout.floatChat') : t('layout.dockChat')}
            aria-label={docked ? t('layout.floatChat') : t('layout.dockChat')}
            className="btn-icon-header header-room-inline-icon chat-dock-toggle"
            onClick={toggleDocked}
          >
            <AppIcon name={docked ? 'panel-floating' : 'panel-docked'} size={15} />
          </TooltipButton>
          <TooltipButton
            tooltip={t('message.182641374267')}
            aria-label={t('message.182641374267')}
            className="btn-icon-header header-room-inline-icon chat-panel-close"
            onClick={toggleSidebar}
          >
            <X size={15} aria-hidden="true" />
          </TooltipButton>
        </div>
      </div>

      <ContentTransition value={activeTab} className="content-transition-fill">
        {(tab) => (tab === 'chat' ? <ChatPane /> : <ParticipantsPane />)}
      </ContentTransition>
    </aside>
  );
};
