import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import React, { Suspense, lazy } from 'react';
import { useModal } from '../../../hooks/useModal';
import type { BusinessDisconnectCause } from '../../../services/business_media_transport';
import type { BusinessCaptureKind, BusinessDesktopClient } from '../../../services/business_workspace';
import { BusinessRoomDock } from './BusinessRoomDock';
import { BusinessRoomSidebar } from './BusinessRoomSidebar';
import { BusinessRoomStage } from './BusinessRoomStage';
import { useBusinessRoom } from './useBusinessRoom';
import { useBusinessRoomApps } from './useBusinessRoomApps';
import type { JoinedBusinessRoom } from './useBusinessRoomEntry';
import { useBusinessRoomHost } from './useBusinessRoomHost';
import './business_room.css';

const AppsModal = lazy(() => import('../../modals/AppsModal').then((m) => ({ default: m.AppsModal })));

interface BusinessRoomViewProps {
  client: BusinessDesktopClient;
  joined: JoinedBusinessRoom;
  admissionRevision: number;
  onExit: (cause: BusinessDisconnectCause) => void;
}

/** Server-hosted workspace room. */
export const BusinessRoomView: React.FC<BusinessRoomViewProps> = ({ client, joined, admissionRevision, onExit }) => {
  useLocale();
  const { activeModal } = useModal();
  const canModerate = joined.canModerate === true;
  const room = useBusinessRoom(
    { ...joined.session, maxVideoBitrateKbps: joined.qualityPolicy?.maxVideoBitrateKbps },
    onExit,
  );
  const host = useBusinessRoomHost({
    client,
    orgId: joined.organization.id,
    roomId: joined.room.id,
    enabled: canModerate,
    admissionRevision,
  });
  const apps = useBusinessRoomApps(room, joined.room.enabledApps);

  const { capture, participants } = room;
  const local = participants.find((participant) => participant.isLocal);
  const captureKinds = (['recording', 'transcription'] as BusinessCaptureKind[]).filter(
    (kind) => canModerate && joined.capture?.[kind],
  );

  return (
    <div className="room-layout">
      <div className="stream-area">
        {room.connected ? (
          <BusinessRoomStage participants={participants} apps={apps.instances} />
        ) : (
          <div className="business-auth-view">
            <span className="loading-spinner" role="status" aria-label={t('business.room.joining')} />
          </div>
        )}

        <div className="business-room-status" role="status">
          {capture.recording && <span className="is-live">{t('business.room.recording')}</span>}
          {capture.transcription && <span className="is-live">{t('business.room.transcribing')}</span>}
          {room.reconnecting && <span>{t('business.room.reconnecting')}</span>}
        </div>

        <BusinessRoomDock
          devices={{
            mic: local?.micEnabled ?? false,
            camera: local?.cameraEnabled ?? false,
            screen: local?.screenEnabled ?? false,
          }}
          appsAvailable={apps.available && room.connected}
          captureKinds={captureKinds}
          capture={capture}
          busyCapture={host.busyCapture}
          onToggleDevice={(device, enabled) => void room.toggleDevice(device, enabled)}
          onToggleCapture={(kind, action) => void host.setCapture(kind, action)}
          onLeave={() => onExit('left')}
        />
        <BusinessRoomSidebar
          participants={participants}
          messages={room.messages}
          host={canModerate ? host : null}
          onSendChat={room.sendChat}
        />
      </div>
      <Suspense fallback={null}>{activeModal === 'apps' && <AppsModal kinds={apps.kinds} />}</Suspense>
    </div>
  );
};
