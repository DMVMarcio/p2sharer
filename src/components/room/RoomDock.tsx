import { websiteUrl } from '../../platform/website';
import { isTauri } from '@tauri-apps/api/core';
import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import { stateStore } from '../../core/state_store';
import React from 'react';
import { useRoom } from '../../hooks/useRoom';
import { useModal } from '../../hooks/useModal';
import { Tooltip } from '../common/overlays/Tooltip';
import { Camera, Monitor, Pencil, Plus, Square } from 'lucide-react';
import { useContextMenu, type ContextMenuAction } from '../common/overlays/ContextMenu';
import { roomService } from '../../services/room_service';
import { VoiceControlsBar } from './voice/VoiceControlsBar';
import { AppIcon } from '../common/AppIcon';

/** Floating room controls. They stay visible while this client sends audio or video. */
export const RoomDock: React.FC<{ onLeaveRoom?: () => void }> = ({ onLeaveRoom }) => {
  useLocale();
  const { roomSlots, voiceMicMuted, voiceDeafened, layoutMode, isSpotlightTrayCollapsed, toggleSpotlightTray } =
    useRoom();
  const { openModal } = useModal();
  const openContextMenu = useContextMenu();

  const localStreams = roomSlots.filter((slot) => slot.isLocal && slot.isStreaming && slot.mediaId);
  const isBroadcasting = localStreams.length > 0;

  const isSending = isBroadcasting || voiceMicMuted === false || Boolean(voiceDeafened);

  const inFocus = layoutMode === 'spotlight';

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
        clientY: bounds.top,
        preventDefault: () => event.preventDefault(),
        stopPropagation: () => event.stopPropagation(),
      },
      actions,
      { toggle: true, placement: 'top-center' },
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
        clientY: bounds.top,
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
      { toggle: true, placement: 'top-center' },
    );
  };

  return (
    <div className={`room-dock-shell${isSending ? ' is-sending' : ''}`}>
      <Tooltip content={t('message.b4479dd728f5')}>
        <button
          type="button"
          className={`room-tray-toggle${inFocus ? ' is-available' : ''}`}
          id="btn-toggle-spotlight-tray"
          aria-expanded={!isSpotlightTrayCollapsed}
          aria-controls="spotlight-tray-strip"
          aria-label={t('message.b4479dd728f5')}
          inert={!inFocus}
          onClick={toggleSpotlightTray}
        >
          <AppIcon name="chevron-down" size={14} />
        </button>
      </Tooltip>
      <nav className="room-dock" aria-label={t('voice.controlsGroupAria')}>
        <div className="room-dock-section">
          <VoiceControlsBar />
        </div>

        <div className="room-dock-section">
          <Tooltip content={isBroadcasting ? t('message.491c33633da0') : t('message.725623b9ce22')}>
            <button
              type="button"
              className={`room-dock-btn ${isBroadcasting ? 'is-active' : ''}`}
              id="btn-toggle-share-screen"
              onClick={handleToggleTransmission}
              aria-label={isBroadcasting ? t('message.491c33633da0') : t('message.85344dae041c')}
              aria-haspopup={isBroadcasting ? 'menu' : undefined}
            >
              <AppIcon name="device-pc" size={18} />
              <span className={`stream-sharing-indicator ${isBroadcasting ? 'active' : ''}`} id="stream-sharing-dot" />
              <span className="sr-only" id="label-share-screen">
                {isBroadcasting ? t('message.15589e9e374d') : t('message.85344dae041c')}
              </span>
            </button>
          </Tooltip>

          {isBroadcasting && (
            <Tooltip content={t('message.6ef17b51fd93')}>
              <button
                type="button"
                className="room-dock-btn is-danger"
                id="btn-stop-transmission"
                onClick={handleStopTransmission}
                aria-label={t('message.6ef17b51fd93')}
                aria-haspopup={localStreams.length > 1 ? 'menu' : undefined}
              >
                <Square size={15} fill="currentColor" aria-hidden="true" />
              </button>
            </Tooltip>
          )}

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
                type="button"
                className="room-dock-btn"
                id="btn-open-audio-filter"
                disabled={!isTauri()}
                onClick={() => openModal('audioFilter')}
                aria-label={t('message.44d9ce86bda1')}
              >
                <AppIcon name="speech-to-film" size={18} />
              </button>
            </span>
          </Tooltip>

          <Tooltip content={t('message.88aff1752712')}>
            <button
              type="button"
              className="room-dock-btn"
              aria-label={t('message.7679ca8f8a85')}
              onClick={() => openModal('apps')}
            >
              <AppIcon name="dashboard" size={18} />
            </button>
          </Tooltip>
        </div>

        <div className="room-dock-section">
          <Tooltip content={t('message.7b7b91d7fe87')}>
            <button
              type="button"
              className="room-dock-btn is-leave"
              id="btn-leave-room"
              onClick={() => (onLeaveRoom ? onLeaveRoom() : void roomService.leaveRoom())}
              aria-label={t('message.7b7b91d7fe87')}
            >
              <AppIcon name="sign-out" size={18} />
            </button>
          </Tooltip>
        </div>
      </nav>
    </div>
  );
};
