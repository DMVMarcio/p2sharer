import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { stateStore } from '../../../core/state_store';
import { useIsMobile } from '../../../hooks/ui/useIsMobile';
import { useModal } from '../../../hooks/useModal';
import { useStore } from '../../../hooks/useStore';
import type { BusinessDisconnectCause } from '../../../services/business_media_transport';
import type { BusinessCaptureKind, BusinessDesktopClient } from '../../../services/business_workspace';
import { AppIcon } from '../../common/AppIcon';
import { TooltipButton } from '../../common/overlays/TooltipButton';
import { UnreadChatBadge } from '../../room/chat/UnreadChatBadge';
import { BusinessRoomDock } from './BusinessRoomDock';
import { BusinessRoomSidebar } from './BusinessRoomSidebar';
import { BusinessRoomStage } from './BusinessRoomStage';
import { useBusinessRoom } from './useBusinessRoom';
import { useBusinessRoomApps } from './useBusinessRoomApps';
import type { JoinedBusinessRoom } from './useBusinessRoomEntry';
import { useBusinessRoomHost } from './useBusinessRoomHost';
import './business_room.css';

const AppsModal = lazy(() => import('../../modals/AppsModal').then((m) => ({ default: m.AppsModal })));
const ScreenPickerModal = lazy(() =>
  import('../../modals/capture/ScreenPickerModal').then((m) => ({ default: m.ScreenPickerModal })),
);
const AudioFilterModal = lazy(() =>
  import('../../modals/AudioFilterModal').then((m) => ({ default: m.AudioFilterModal })),
);

function setSidebarOpen(open: boolean): void {
  stateStore.set((state) => {
    state.isSidebarCollapsed = !open;
  });
}

function setSidebarTab(tab: 'chat' | 'participants'): void {
  stateStore.set((state) => {
    state.sidebarTab = tab;
  });
}

interface BusinessRoomViewProps {
  client: BusinessDesktopClient;
  joined: JoinedBusinessRoom;
  admissionRevision: number;
  onExit: (cause: BusinessDisconnectCause) => void;
}

/** Server-hosted workspace room sharing the official RoomView layout structure. */
export const BusinessRoomView: React.FC<BusinessRoomViewProps> = ({ client, joined, admissionRevision, onExit }) => {
  useLocale();
  const { activeModal } = useModal();
  const layoutRef = useRef<HTMLDivElement>(null);
  const isMobile = useIsMobile();
  const isDocked = useStore((s) => s.isChatDocked) && !isMobile;

  // Shared with the activity notices, which need to know whether the chat is on screen and to open it.
  const sidebarOpen = !useStore((s) => s.isSidebarCollapsed);
  const sidebarTab = useStore((s) => s.sidebarTab);
  const [readCount, setReadCount] = useState(0);

  const canModerate = joined.canModerate === true;
  const room = useBusinessRoom(
    {
      ...joined.session,
      maxVideoBitrateKbps: joined.qualityPolicy?.maxVideoBitrateKbps,
      chat: {
        client,
        roomId: joined.room.id,
        chatToken: joined.chatToken,
        identity: joined.participantIdentity,
      },
    },
    onExit,
  );
  const host = useBusinessRoomHost({
    client,
    orgId: joined.organization.id,
    roomId: joined.room.id,
    enabled: canModerate,
    admissionRevision,
  });
  const apps = useBusinessRoomApps(room, joined.room.enabledApps, {
    client,
    roomId: joined.room.id,
    chatToken: joined.chatToken,
  });

  useLayoutEffect(() => {
    setSidebarTab('chat');
    setSidebarOpen(false);
    return () => setSidebarOpen(false);
  }, []);

  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const { capture, participants, messages } = room;
  const local = participants.find((participant) => participant.isLocal);
  const captureKinds = (['recording', 'transcription'] as BusinessCaptureKind[]).filter(
    (kind) => canModerate && joined.capture?.[kind],
  );

  const readingChat = sidebarOpen && sidebarTab === 'chat';
  useEffect(() => {
    if (readingChat && readCount !== messages.length) {
      setReadCount(messages.length);
    }
  }, [readingChat, readCount, messages.length]);

  const unreadChat = readingChat ? 0 : messages.slice(readCount).filter((message) => !message.isLocal).length;
  const waitingCount = host.admissions.length;
  const badgeTotal = unreadChat + waitingCount;

  const toggleSidebar = () => {
    if (!sidebarOpen && waitingCount > 0) setSidebarTab('participants');
    setSidebarOpen(!sidebarOpen);
  };

  const toggleDocked = () => {
    localStorage.setItem('p2sharer_chat_docked', String(!isDocked));
    stateStore.set((state) => {
      state.isChatDocked = !isDocked;
    });
  };

  return (
    <section className="view active" id="view-group-room">
      <div className={`room-layout ${isMobile ? 'is-mobile' : ''}`} id="room-layout-container" ref={layoutRef}>
        <div className="stream-area">
          {room.connected ? (
            <BusinessRoomStage participants={participants} apps={apps.instances} />
          ) : (
            <div className="business-auth-view">
              <span className="loading-spinner" role="status" aria-label={t('business.room.joining')} />
            </div>
          )}

          {(capture.recording || capture.transcription || room.reconnecting) && (
            <div className="business-room-status" role="status">
              {capture.recording && <span className="is-live">{t('business.room.recording')}</span>}
              {capture.transcription && <span className="is-live">{t('business.room.transcribing')}</span>}
              {room.reconnecting && <span>{t('business.room.reconnecting')}</span>}
            </div>
          )}

          <BusinessRoomDock
            devices={{
              mic: local?.micEnabled ?? false,
              camera: local?.cameraEnabled ?? false,
              screen: local?.screenEnabled ?? false,
            }}
            deafened={room.deafened}
            isLocalSpeaking={Boolean(local?.isSpeaking && local?.micEnabled)}
            inputDeviceId={room.inputDeviceId}
            outputDeviceId={room.outputDeviceId}
            appsAvailable={apps.available && room.connected}
            captureKinds={captureKinds}
            capture={capture}
            busyCapture={host.busyCapture}
            onToggleDevice={(device, enabled) => void room.toggleDevice(device, enabled)}
            onToggleDeafened={room.toggleDeafened}
            onSelectInput={(id) => void room.switchAudioInput(id)}
            onSelectOutput={(id) => void room.switchAudioOutput(id)}
            onToggleCapture={(kind, action) => void host.setCapture(kind, action)}
            onLeave={() => onExit('left')}
          />
        </div>

        <BusinessRoomSidebar
          layoutRef={layoutRef}
          docked={isDocked}
          open={sidebarOpen}
          activeTab={sidebarTab}
          unreadChat={unreadChat}
          waitingCount={waitingCount}
          participants={participants}
          volumes={room.volumes}
          messages={messages}
          host={canModerate ? host : null}
          onSelectTab={setSidebarTab}
          onSetVolume={room.setParticipantVolume}
          onToggleDocked={toggleDocked}
          onClose={() => setSidebarOpen(false)}
          onSendChat={room.sendChat}
        />

        <div
          className={`room-chat-fab-wrap ${badgeTotal > 0 ? 'has-unread' : ''} ${isDocked && sidebarOpen ? 'is-hidden' : ''}`}
        >
          <TooltipButton
            tooltip={sidebarOpen ? t('message.182641374267') : t('message.86d416fc47cf')}
            className={`room-chat-fab ${sidebarOpen ? 'is-open' : ''}`}
            id="btn-sidebar-edge-toggle"
            onClick={toggleSidebar}
            aria-expanded={sidebarOpen}
            aria-controls="room-sidebar"
            aria-label={sidebarOpen ? t('message.182641374267') : t('message.86d416fc47cf')}
          >
            <AppIcon name="messages" size={22} />
            {!sidebarOpen && <UnreadChatBadge count={badgeTotal} />}
          </TooltipButton>
        </div>
      </div>
      <Suspense fallback={null}>
        {activeModal === 'apps' && <AppsModal kinds={apps.kinds} />}
        {activeModal === 'screenPicker' && <ScreenPickerModal onConfirmCustom={room.startNativeCapture} />}
        {activeModal === 'audioFilter' && <AudioFilterModal />}
      </Suspense>
    </section>
  );
};
