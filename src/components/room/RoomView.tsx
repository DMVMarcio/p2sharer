import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import React, { useEffect, useRef, useState } from 'react';
import { UnreadChatBadge } from './chat/UnreadChatBadge';
import { RoomDock } from './RoomDock';
import { StreamFilterGroup } from './stream/StreamFilterGroup';
import { RoomVideoContainer } from './video/RoomVideoContainer';
import { RoomSidebar } from './RoomSidebar';
import { ChatFileRequests } from './chat/ChatFileRequests';
import { useRoom } from '../../hooks/useRoom';
import { useModal } from '../../hooks/useModal';
import { useStore } from '../../hooks/useStore';
import { useIsMobile } from '../../hooks/ui/useIsMobile';
import { stateStore } from '../../core/state_store';
import { TooltipButton } from '../common/overlays/TooltipButton';
import { AppIcon } from '../common/AppIcon';
import { AlertTriangle, Plus, X } from 'lucide-react';

export const RoomView: React.FC<{ onLeaveRoom?: () => void }> = ({ onLeaveRoom }) => {
  useLocale();
  const {
    isSidebarCollapsed,
    toggleSidebar,
    unreadChatMessages,
    isWaitingForAdmission,
    isAdmitterOnline,
    connectingOverlay,
  } = useRoom();
  const { openModal } = useModal();
  const layoutRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const isDocked = useStore((s) => s.isChatDocked) && !isMobile;
  const [waitingHostDismissed, setWaitingHostDismissed] = useState(false);

  useEffect(() => {
    if (!isWaitingForAdmission || isAdmitterOnline) {
      setWaitingHostDismissed(false);
    }
  }, [isWaitingForAdmission, isAdmitterOnline]);

  useEffect(() => {
    if (isMobile) {
      stateStore.set((s) => {
        s.isSidebarCollapsed = true;
      });
    }
  }, [isMobile]);

  return (
    <section className="view active" id="view-group-room">
      <div className={`room-layout ${isMobile ? 'is-mobile' : ''}`} id="room-layout-container" ref={layoutRef}>
        <div className="stream-area">
          {isWaitingForAdmission && !isAdmitterOnline && !connectingOverlay.visible && !waitingHostDismissed && (
            <div className="room-waiting-host-banner" role="status" aria-live="polite">
              <div className="room-waiting-host-banner-copy">
                <AlertTriangle size={16} aria-hidden="true" />
                <span>{t('room.waitingHostBanner')}</span>
              </div>
              <div className="room-waiting-host-banner-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openModal('createRoom')}>
                  <Plus size={14} aria-hidden="true" />
                  <span>{t('room.waitingHostCreateAction')}</span>
                </button>
                <TooltipButton
                  className="btn-icon-header room-waiting-host-dismiss"
                  tooltip={t('room.dismissWaitingHostBanner')}
                  aria-label={t('room.dismissWaitingHostBanner')}
                  onClick={() => setWaitingHostDismissed(true)}
                >
                  <X size={14} aria-hidden="true" />
                </TooltipButton>
              </div>
            </div>
          )}
          {isMobile && (
            <div className="stream-filter-strip">
              <StreamFilterGroup />
            </div>
          )}
          <RoomVideoContainer />
          <RoomDock onLeaveRoom={onLeaveRoom} />
        </div>

        <RoomSidebar layoutRef={layoutRef} docked={isDocked} />

        <div
          className={`room-chat-fab-wrap ${unreadChatMessages > 0 ? 'has-unread' : ''} ${isDocked && !isSidebarCollapsed ? 'is-hidden' : ''}`}
        >
          <TooltipButton
            tooltip={isSidebarCollapsed ? t('message.86d416fc47cf') : t('message.182641374267')}
            className={`room-chat-fab ${!isSidebarCollapsed ? 'is-open' : ''}`}
            id="btn-sidebar-edge-toggle"
            onClick={toggleSidebar}
            aria-expanded={!isSidebarCollapsed}
            aria-controls="room-sidebar"
            aria-label={isSidebarCollapsed ? t('message.86d416fc47cf') : t('message.182641374267')}
          >
            <AppIcon name="messages" size={22} />
            {isSidebarCollapsed && <UnreadChatBadge count={unreadChatMessages} />}
          </TooltipButton>
        </div>
      </div>
      <ChatFileRequests />
    </section>
  );
};
