import React, { useEffect, useState } from 'react';
import { t } from '../../../i18n';
import { roomAppsService } from '../../../apps/room_apps_service';
import { useLocale } from '../../../hooks/useLocale';
import { useRoom } from '../../../hooks/useRoom';
import { useStore } from '../../../hooks/useStore';
import { AppIcon } from '../../common/AppIcon';
import { Tooltip } from '../../common/overlays/Tooltip';

/** Room content filters with live counts. The header shows them on desktop, the stage on mobile. */
export const StreamFilterGroup: React.FC = () => {
  useLocale();
  const { roomSlots, streamFilter, setStreamFilter } = useRoom();
  const subscribedStreams = useStore((s) => s.subscribedStreams);
  const [appCounts, setAppCounts] = useState(() => ({
    total: roomAppsService.getInstances().length,
    joined: roomAppsService.getJoinedInstances().length,
  }));
  useEffect(
    () =>
      roomAppsService.subscribe(() => {
        const total = roomAppsService.getInstances().length;
        const joined = roomAppsService.getJoinedInstances().length;
        setAppCounts((previous) =>
          previous.total === total && previous.joined === joined ? previous : { total, joined },
        );
      }),
    [],
  );

  const totalCount = roomSlots.length + appCounts.total;
  const streamingCount = roomSlots.filter((slot) => slot.isStreaming).length + appCounts.total;
  const watchingCount =
    roomSlots.filter((slot) => !slot.isLocal && slot.isStreaming && subscribedStreams.has(slot.peerId)).length +
    appCounts.joined;

  return (
    <div className="stream-filter-group" role="group" aria-label={t('message.12a023948f61')}>
      <Tooltip content={t('message.b5795d28fab4', { v0: totalCount })}>
        <button
          type="button"
          className={`btn-stream-filter ${streamFilter === 'all' ? 'active' : ''}`}
          aria-pressed={streamFilter === 'all'}
          onClick={() => setStreamFilter('all')}
          aria-label={t('message.1d5d07001ab4')}
        >
          <span>{t('message.bd02b9a7d71d')}</span>
          <span className="filter-count-badge">{totalCount}</span>
        </button>
      </Tooltip>

      <Tooltip content={t('message.71108d7b0ee4', { v0: streamingCount })}>
        <button
          type="button"
          className={`btn-stream-filter ${streamFilter === 'streaming' ? 'active' : ''}`}
          aria-pressed={streamFilter === 'streaming'}
          onClick={() => setStreamFilter(streamFilter === 'streaming' ? 'all' : 'streaming')}
          aria-label={t('message.41b29c6a3cb4')}
        >
          <AppIcon name="satellite" size={12} />
          <span>{t('message.3f542b1f9fe7')}</span>
          {streamingCount > 0 && <span className="filter-live-dot" />}
          <span className="filter-count-badge">{streamingCount}</span>
        </button>
      </Tooltip>

      <Tooltip content={t('message.de274ab87c62', { v0: watchingCount })}>
        <button
          type="button"
          className={`btn-stream-filter ${streamFilter === 'watching' ? 'active' : ''}`}
          aria-pressed={streamFilter === 'watching'}
          onClick={() => setStreamFilter(streamFilter === 'watching' ? 'all' : 'watching')}
          aria-label={t('message.9e3dd618b896')}
        >
          <AppIcon name="eye" size={12} />
          <span>{t('message.b1dee94bf475')}</span>
          <span className="filter-count-badge">{watchingCount}</span>
        </button>
      </Tooltip>
    </div>
  );
};
