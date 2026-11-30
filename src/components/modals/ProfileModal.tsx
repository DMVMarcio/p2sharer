import { useSyncExternalStore } from 'react';
import { Clock, MessageCircle, Files, Download, Pencil, Phone, Trophy } from 'lucide-react';
import { ModalDialog } from '../common/overlays/ModalDialog';
import { ProfileAvatar } from '../common/profile/ProfileAvatar';
import { TooltipButton } from '../common/overlays/TooltipButton';
import { Nickname } from '../common/profile/Nickname';
import { modalManager } from '../../hooks/useModal';
import { useStore } from '../../hooks/useStore';
import { useRoom } from '../../hooks/useRoom';
import { profileImages, profileBanners } from '../../core/profile/profile_image';
import { profileStats, formatProfileDuration } from '../../core/profile/profile_stats';
import { getLanguage, t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';

export function ProfileModal() {
  useLocale();
  useSyncExternalStore(profileImages.subscribe, profileImages.snapshot);
  useSyncExternalStore(profileBanners.subscribe, profileBanners.snapshot);
  useSyncExternalStore(profileStats.subscribe, profileStats.snapshot);
  const username = useStore((state) => state.username);
  const { peers } = useRoom();
  const target = modalManager.getProfileTarget();
  if (!target) return null;
  const name = target.isLocal ? username : (peers.find((peer) => peer.id === target.peerId)?.username ?? target.name);
  const banner = profileBanners.url(target.peerId, target.isLocal);
  const stats = profileStats.get(target.peerId, target.isLocal);
  const number = (value: number) => new Intl.NumberFormat(getLanguage()).format(value);
  const tiles = stats
    ? [
        { label: 'profile.stats.callTime', value: formatProfileDuration(stats.callMs), icon: Clock },
        { label: 'profile.stats.messages', value: number(stats.messages), icon: MessageCircle },
        { label: 'profile.stats.filesSent', value: number(stats.filesSent), icon: Files },
        { label: 'profile.stats.filesReceived', value: number(stats.filesReceived), icon: Download },
        { label: 'profile.stats.calls', value: number(stats.calls), icon: Phone },
        { label: 'profile.stats.longestCall', value: formatProfileDuration(stats.longestCallMs), icon: Trophy },
      ]
    : [];
  return (
    <ModalDialog
      closeOnOutside
      title={t('profile.title')}
      headerless
      className="profile-view-modal"
      headerActions={
        target.isLocal && (
          <TooltipButton
            className="btn-close modal-overlay-close"
            tooltip={t('profile.edit')}
            onClick={() => modalManager.open('settings')}
          >
            <Pencil size={16} aria-hidden="true" />
          </TooltipButton>
        )
      }
      onClose={() => modalManager.open(null)}
    >
      <div
        className={`profile-view-banner${banner ? '' : ' is-empty'}`}
        style={{ backgroundColor: profileImages.background(target.peerId, target.isLocal, target.color) }}
      >
        {banner && <img src={banner} alt="" draggable={false} />}
      </div>
      <div className="profile-view-content">
        <div className="profile-view-identity">
          <ProfileAvatar
            peerId={target.peerId}
            isLocal={target.isLocal}
            name={name}
            color={target.color}
            imageUrl={target.imageUrl}
            className="profile-view-avatar"
            animated
          />
          <h3>
            <Nickname name={name} peerId={target.peerId} isLocal={target.isLocal} animated />
          </h3>
        </div>
        {!target.hideStats && stats !== null && (
          <>
            <h4>{t('profile.stats.title')}</h4>
            {stats ? (
              <dl className="profile-stats-grid">
                {tiles.map(({ label, value, icon: Icon }) => (
                  <div key={label}>
                    <dt>
                      <Icon size={16} aria-hidden="true" />
                      {t(label)}
                    </dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="profile-stats-note">{t('profile.stats.unavailable')}</p>
            )}
          </>
        )}
      </div>
    </ModalDialog>
  );
}
