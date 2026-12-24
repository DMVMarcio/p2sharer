import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { MicOff } from 'lucide-react';
import React, { useEffect, useRef } from 'react';
import { RoomAppCard } from '../../../apps/RoomAppCard';
import type { RoomAppInstance } from '../../../apps/types';
import { useStore } from '../../../hooks/useStore';
import type { BusinessParticipant, BusinessVideoSource } from '../../../services/business_media_transport';
import { ProfileAvatar } from '../../common/profile/ProfileAvatar';
import { participantColor } from '../../../core/profile/participant_color';

interface BusinessRoomStageProps {
  participants: BusinessParticipant[];
  apps: RoomAppInstance[];
}

const BusinessVideo: React.FC<{ source: BusinessVideoSource; mirror: boolean }> = ({ source, mirror }) => {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    source.attach(element);
    return () => void source.detach(element);
  }, [source]);
  return <video ref={ref} className={mirror ? 'is-mirrored' : undefined} autoPlay playsInline muted />;
};

const BusinessTile: React.FC<{
  participant: BusinessParticipant;
  source: BusinessVideoSource | null;
  isScreen?: boolean;
}> = ({ participant, source, isScreen = false }) => (
  <div className={`business-video-tile${participant.isSpeaking && !isScreen ? ' is-speaking' : ''}`}>
    {source ? (
      <BusinessVideo source={source} mirror={participant.isLocal && !isScreen} />
    ) : (
      <ProfileAvatar
        peerId={participant.identity}
        name={participant.name}
        color={participantColor(participant.identity)}
        isLocal={participant.isLocal}
        className="business-tile-avatar"
      />
    )}
    <span className="business-tile-hud">
      <span>
        {participant.name}
        {participant.isLocal && ` (${t('business.room.you')})`}
      </span>
      {!participant.micEnabled && !isScreen && <MicOff size={13} aria-hidden="true" />}
    </span>
  </div>
);

export const BusinessRoomStage: React.FC<BusinessRoomStageProps> = ({ participants, apps }) => {
  useLocale();
  const pinnedPeerId = useStore((state) => (state.layoutMode === 'spotlight' ? state.pinnedPeerId : null));
  const featuredId = apps.find((app) => pinnedPeerId === `app:${app.id}`)?.id;

  return (
    <div className="business-room-canvas">
      <div className={`business-room-stage${featuredId ? ' has-featured' : ''}`}>
        {/* Apps keep one position in the tree, so a playing video survives being featured. */}
        {apps.map((app) => (
          <RoomAppCard key={app.id} instance={app} isFeatured={app.id === featuredId} compact={app.id !== featuredId} />
        ))}
        {participants.map((participant) => (
          <React.Fragment key={participant.identity}>
            {participant.screenTrack && (
              <BusinessTile participant={participant} source={participant.screenTrack} isScreen />
            )}
            <BusinessTile participant={participant} source={participant.cameraTrack} />
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};
