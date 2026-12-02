import { websiteUrl } from '../../../platform/website';
import { isTauri } from '@tauri-apps/api/core';
import { t } from '../../../i18n';
import { useLocale } from '../../../hooks/useLocale';
import { Settings2, MessageSquare, Users } from 'lucide-react';
import { stateStore } from '../../../core/state_store';
import React, { useEffect, useState } from 'react';
import { roomAppsService } from '../../../apps/room_apps_service';
import { useRoom } from '../../../hooks/useRoom';
import { useModal } from '../../../hooks/useModal';
import { useStore } from '../../../hooks/useStore';
import { Tooltip } from '../../common/overlays/Tooltip';
import { AppWindow, Square, ChevronDown, Camera, Monitor, Plus, Pencil } from 'lucide-react';
import { useContextMenu, type ContextMenuAction } from '../../common/overlays/ContextMenu';
import { roomService } from '../../../services/room_service';
import { UnreadChatBadge } from '../chat/UnreadChatBadge';
import { VoiceControlsBar } from '../voice/VoiceControlsBar';

export const StreamHeaderBar: React.FC = () => {
  useLocale();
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
  const { roomSlots, streamFilter, setStreamFilter, peers, isSidebarCollapsed, sidebarTab, unreadChatMessages } =
    useRoom();
  const { openModal } = useModal();
  const openContextMenu = useContextMenu();
  const subscribedStreams = useStore((s) => s.subscribedStreams);

  const totalCount = roomSlots.length + appCounts.total;
  const localStreams = roomSlots.filter((slot) => slot.isLocal && slot.isStreaming && slot.mediaId);
  const isBroadcasting = localStreams.length > 0;
  const streamingCount = roomSlots.filter((s) => s.isStreaming).length + appCounts.total;
  const watchingCount =
    roomSlots.filter((s) => !s.isLocal && s.isStreaming && subscribedStreams.has(s.peerId)).length + appCounts.joined;

  const startTransmission = () => {
    stateStore.set((state) => {
      state.editingStreamId = null;
    });
    openModal('screenPicker');
  };
  const handleToggleTransmission = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!isBroadcasting) {
      startTransmission();
      return;
    }
    const actions: ContextMenuAction[] = localStreams.map((slot) => {
      const label =
        slot.mediaLabel || (slot.mediaKind === 'camera' ? t('message.dafb61aca12d') : t('message.2d31efc9c2ed'));
      return {
        id: `edit-${slot.mediaId}`,
        label,
        icon: (
          <span className="transmission-source-icon">
            {slot.mediaKind === 'camera' ? <Camera size={17} /> : <Monitor size={17} />}
            <span className="stream-sharing-indicator active" />
          </span>
        ),
        trailingIcon: <Pencil size={15} />,
        tooltip: t('message.c0a6f99cb765', { v0: label }),
        onSelect: () => {
          roomService.capture.editTransmission(slot.mediaId!);
          openModal('screenPicker');
        },
        secondary: {
          get label() {
            return t('message.bc7431b85054', { v0: label });
          },
          icon: <Square size={14} fill="currentColor" aria-hidden="true" />,
          danger: true,
          onSelect: () => roomService.capture.stopTransmission(slot.mediaId!),
        },
      };
    });
    actions.push({
      id: 'new-transmission',
      get label() {
        return t('message.632a0a6c5999');
      },
      icon: <Plus size={15} />,
      separator: true,
      onSelect: startTransmission,
    });
    const bounds = event.currentTarget.getBoundingClientRect();
    openContextMenu(
      {
        currentTarget: event.currentTarget,
        clientX: bounds.left,
        clientY: bounds.bottom,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
      },
      actions,
    );
  };

  const handleStopTransmission = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (localStreams.length === 1) {
      roomService.capture.stopTransmission(localStreams[0].mediaId!);
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    openContextMenu(
      {
        currentTarget: event.currentTarget,
        clientX: bounds.left,
        clientY: bounds.bottom,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
      },
      localStreams.map((slot) => ({
        id: `stop-${slot.mediaId}`,
        label: t('message.bc7431b85054', {
          v0: slot.mediaLabel || (slot.mediaKind === 'camera' ? t('message.dafb61aca12d') : t('message.2d31efc9c2ed')),
        }),
        icon: slot.mediaKind === 'camera' ? <Camera size={15} /> : <Monitor size={15} />,
        danger: true,
        onSelect: () => roomService.capture.stopTransmission(slot.mediaId!),
      })),
    );
  };

  return (
    <div className="stream-header-bar">
      {/* Stream Filter Controls on Left */}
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
            <span className="filter-live-dot"></span>
            <span>{t('message.3f542b1f9fe7')}</span>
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
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            <span>{t('message.b1dee94bf475')}</span>
            <span className="filter-count-badge">{watchingCount}</span>
          </button>
        </Tooltip>
      </div>

      <div className="stream-actions">
        {/* Mobile Chat and Participants Sidebar Toggles */}
        <div className="stream-mobile-sidebar-toggles" role="group">
          <button
            type="button"
            className={`btn btn-sm btn-compact btn-outline stream-mobile-tab-btn ${!isSidebarCollapsed && sidebarTab === 'chat' ? 'active' : ''}`}
            onClick={() => {
              stateStore.set((state) => {
                if (state.isSidebarCollapsed) {
                  state.isSidebarCollapsed = false;
                  state.sidebarTab = 'chat';
                  state.unreadChatMessages = 0;
                } else if (state.sidebarTab === 'chat') {
                  state.isSidebarCollapsed = true;
                } else {
                  state.sidebarTab = 'chat';
                  state.unreadChatMessages = 0;
                }
              });
            }}
            aria-expanded={!isSidebarCollapsed && sidebarTab === 'chat'}
            aria-label={t('message.86d416fc47cf')}
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span className="btn-text">{t('twitch.chat')}</span>
            {unreadChatMessages > 0 && <UnreadChatBadge count={unreadChatMessages} />}
          </button>
          <button
            type="button"
            className={`btn btn-sm btn-compact btn-outline stream-mobile-tab-btn ${!isSidebarCollapsed && sidebarTab === 'participants' ? 'active' : ''}`}
            onClick={() => {
              stateStore.set((state) => {
                if (state.isSidebarCollapsed) {
                  state.isSidebarCollapsed = false;
                  state.sidebarTab = 'participants';
                } else if (state.sidebarTab === 'participants') {
                  state.isSidebarCollapsed = true;
                } else {
                  state.sidebarTab = 'participants';
                }
              });
            }}
            aria-expanded={!isSidebarCollapsed && sidebarTab === 'participants'}
            aria-label={t('common.people')}
          >
            <Users size={14} aria-hidden="true" />
            <span className="btn-text">{peers.length + 1}</span>
          </button>
        </div>

        <VoiceControlsBar />

        <Tooltip content={t('message.88aff1752712')}>
          <button
            className="btn btn-sm btn-outline btn-compact"
            aria-label={t('message.7679ca8f8a85')}
            onClick={() => openModal('apps')}
          >
            <AppWindow size={14} strokeWidth={2} />
            <span className="btn-text">{t('common.apps')}</span>
          </button>
        </Tooltip>
        {/* Transmission Button */}
        <Tooltip content={isBroadcasting ? t('message.491c33633da0') : t('message.725623b9ce22')}>
          <button
            className={`btn btn-sm btn-compact btn-outline ${isBroadcasting ? 'btn-transmission-menu' : ''}`}
            id="btn-toggle-share-screen"
            onClick={handleToggleTransmission}
            aria-label={isBroadcasting ? t('message.491c33633da0') : t('message.85344dae041c')}
            aria-haspopup={isBroadcasting ? 'menu' : undefined}
          >
            <span
              className={`stream-sharing-indicator ${isBroadcasting ? 'active' : ''}`}
              id="stream-sharing-dot"
            ></span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3" />
              <path d="M8 21h8" />
              <path d="M12 17v4" />
              <path d="m17 8 5-5" />
              <path d="M17 3h5v5" />
            </svg>
            <span className="btn-text" id="label-share-screen">
              {isBroadcasting ? t('message.15589e9e374d') : t('message.85344dae041c')}
            </span>
            {isBroadcasting && <ChevronDown className="transmission-chevron" size={12} aria-hidden="true" />}
          </button>
        </Tooltip>

        {isBroadcasting && (
          <button
            type="button"
            className="btn btn-sm btn-danger btn-stop-transmission"
            id="btn-stop-transmission"
            onClick={handleStopTransmission}
            aria-haspopup={localStreams.length > 1 ? 'menu' : undefined}
          >
            <Square size={14} aria-hidden="true" />
            <span>{t('message.6ef17b51fd93')}</span>
            {localStreams.length > 1 && <ChevronDown size={12} aria-hidden="true" />}
          </button>
        )}

        {/* Audio Filter Config */}
        <Tooltip
          interactive={!isTauri()}
          content={
            isTauri() ? (
              t('message.44d9ce86bda1')
            ) : (
              <span className="desktop-feature-message">
                <span>{t('web.audioDesktop')}</span>
                <a href={websiteUrl('/download')} target="_blank" rel="noopener noreferrer">
                  {t('downloads.title')}
                </a>
              </span>
            )
          }
        >
          <span
            className="desktop-feature-trigger"
            tabIndex={!isTauri() ? 0 : undefined}
            role="group"
            aria-label={t('message.44d9ce86bda1')}
          >
            <button
              className="btn btn-sm btn-outline btn-compact"
              id="btn-open-audio-filter"
              disabled={!isTauri()}
              onClick={() => openModal('audioFilter')}
              aria-label={t('message.44d9ce86bda1')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="4" x2="4" y1="21" y2="14" />
                <line x1="4" x2="4" y1="10" y2="3" />
                <line x1="12" x2="12" y1="21" y2="12" />
                <line x1="12" x2="12" y1="8" y2="3" />
                <line x1="20" x2="20" y1="21" y2="16" />
                <line x1="20" x2="20" y1="12" y2="3" />
                <line x1="1" x2="7" y1="14" y2="14" />
                <line x1="9" x2="15" y1="8" y2="8" />
                <line x1="17" x2="23" y1="16" y2="16" />
              </svg>
              <span className="btn-text">{t('message.195c60bb2325')}</span>
            </button>
          </span>
        </Tooltip>

        {/* Room settings */}
        <Tooltip content={t('message.7efe8d00498f')}>
          <button
            className="btn btn-sm btn-outline btn-compact"
            id="btn-open-room-security"
            onClick={() => openModal('roomSecurity')}
            aria-label={t('message.7efe8d00498f')}
          >
            <Settings2 size={14} aria-hidden="true" />
            <span className="btn-text" id="label-room-security">
              {t('message.46a6407e52eb')}
            </span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
