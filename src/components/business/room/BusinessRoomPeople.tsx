import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Check, MicOff, PhoneOff, UserX, Volume2, VolumeX, X } from 'lucide-react';
import React, { useState } from 'react';
import type { BusinessParticipant } from '../../../services/business_media_transport';
import { ModalDialog } from '../../common/overlays/ModalDialog';
import { TooltipButton } from '../../common/overlays/TooltipButton';
import { ProfileAvatar } from '../../common/profile/ProfileAvatar';
import { participantColor } from '../../../core/profile/participant_color';
import type { useBusinessRoomHost } from './useBusinessRoomHost';

interface BusinessRoomPeopleProps {
  participants: BusinessParticipant[];
  volumes: Record<string, number>;
  onSetVolume: (identity: string, volume: number) => void;
  /** Null for participants without permission to moderate. */
  host: ReturnType<typeof useBusinessRoomHost> | null;
}

type Confirmation = { kind: 'remove'; participant: BusinessParticipant } | { kind: 'end' };

export const BusinessRoomPeople: React.FC<BusinessRoomPeopleProps> = ({ participants, volumes, onSetVolume, host }) => {
  useLocale();
  const [confirming, setConfirming] = useState<Confirmation | null>(null);

  const confirmLabel = t(confirming?.kind === 'end' ? 'business.room.endRoom' : 'business.room.remove');
  const confirm = () => {
    if (confirming?.kind === 'remove') void host?.remove(confirming.participant.identity);
    else void host?.end();
    setConfirming(null);
  };

  return (
    <div className="business-room-people">
      {host && host.admissions.length > 0 && (
        <section className="business-room-waiting-list">
          <h4>{t('business.room.waitingList')}</h4>
          {host.admissions.map(({ id, displayName }) => (
            <div key={id} className="business-room-person">
              <span className="business-room-person-name">{displayName}</span>
              <TooltipButton
                tooltip={t('business.room.admit')}
                className="btn btn-primary btn-sm"
                onClick={() => void host.decide(id, 'admit')}
              >
                <Check size={14} />
              </TooltipButton>
              <TooltipButton
                tooltip={t('business.room.deny')}
                className="btn btn-secondary btn-sm"
                onClick={() => void host.decide(id, 'deny')}
              >
                <X size={14} />
              </TooltipButton>
            </div>
          ))}
        </section>
      )}

      {participants.map((participant) => {
        const vol = volumes[participant.identity] ?? 100;
        return (
          <div key={participant.identity} className="business-room-person-card">
            <div className="business-room-person">
              <ProfileAvatar
                peerId={participant.identity}
                name={participant.name}
                color={participantColor(participant.identity)}
                isLocal={participant.isLocal}
                className="business-room-person-avatar"
              />
              <span className="business-room-person-name">
                {participant.name}
                {(participant.isLocal || participant.isGuest) && (
                  <small>{t(participant.isLocal ? 'business.room.you' : 'business.room.guest')}</small>
                )}
              </span>
              {host && !participant.isLocal ? (
                <>
                  <TooltipButton
                    tooltip={t('business.room.mute')}
                    className="btn btn-secondary btn-sm"
                    disabled={!participant.micEnabled}
                    onClick={() => void host.mute(participant.identity)}
                  >
                    <MicOff size={14} />
                  </TooltipButton>
                  <TooltipButton
                    tooltip={t('business.room.remove')}
                    className="btn btn-danger btn-sm"
                    onClick={() => setConfirming({ kind: 'remove', participant })}
                  >
                    <UserX size={14} />
                  </TooltipButton>
                </>
              ) : (
                !participant.micEnabled && <MicOff size={14} aria-hidden="true" />
              )}
            </div>

            {!participant.isLocal && (
              <div className="business-person-volume">
                <TooltipButton
                  tooltip={vol === 0 ? t('voice.unmuteUser') : t('voice.muteUser')}
                  className="btn-icon-header"
                  onClick={() => onSetVolume(participant.identity, vol === 0 ? 100 : 0)}
                >
                  {vol === 0 ? <VolumeX size={14} aria-hidden="true" /> : <Volume2 size={14} aria-hidden="true" />}
                </TooltipButton>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={vol}
                  aria-label={`${participant.name} volume`}
                  className="business-volume-slider"
                  onChange={(e) => onSetVolume(participant.identity, Number(e.target.value))}
                />
                <span className="business-volume-pct">{vol}%</span>
              </div>
            )}
          </div>
        );
      })}

      {host && (
        <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirming({ kind: 'end' })}>
          <PhoneOff size={14} aria-hidden="true" />
          <span>{t('business.room.endRoom')}</span>
        </button>
      )}

      {confirming && (
        <ModalDialog
          title={confirmLabel}
          onClose={() => setConfirming(null)}
          footer={(close) => (
            <>
              <button type="button" className="btn btn-secondary" onClick={close}>
                {t('business.room.cancel')}
              </button>
              <button type="button" className="btn btn-danger" onClick={confirm}>
                {confirmLabel}
              </button>
            </>
          )}
        >
          <p>
            {confirming.kind === 'end'
              ? t('business.room.endRoomConfirm')
              : t('business.room.removeConfirm', { name: confirming.participant.name })}
          </p>
        </ModalDialog>
      )}
    </div>
  );
};
