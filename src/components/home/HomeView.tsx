import { t } from '../../i18n';
import { useLocale } from '../../hooks/useLocale';
import React from 'react';
import logo from '../../assets/logo_right_bottom.webp';
import { AppVersion } from '../common/AppVersion';
import { useModal } from '../../hooks/useModal';
import { useRoom } from '../../hooks/useRoom';
import { SavedRoomsSection } from './SavedRoomsSection';
import { TooltipButton } from '../common/overlays/TooltipButton';
import { AppIcon } from '../common/AppIcon';
import { roomService } from '../../services/room_service';
import { isTauri } from '@tauri-apps/api/core';

export const HomeView: React.FC<{ onScrollChange?: (scrolled: boolean) => void }> = ({ onScrollChange }) => {
  useLocale();
  const { openModal } = useModal();
  const { username } = useRoom();

  const handleCreateRoom = () => {
    if (!username) {
      openModal('username');
    } else {
      openModal('createRoom');
    }
  };

  const handleJoinRoom = () => {
    roomService.pendingJoinInvite = '';
    roomService.pendingJoinAsOwner = false;
    roomService.pendingJoinPassword = '';
    roomService.pendingJoinError = '';
    if (!username) {
      openModal('username');
    } else {
      openModal('joinRoom');
    }
  };

  const displayName = username.trim() || t('home.defaultUser');

  return (
    <section
      className="view active"
      id="view-home"
      onScroll={(event) => onScrollChange?.(event.currentTarget.scrollTop > 8)}
    >
      <div className="home-bg-mascot" aria-hidden="true">
        <img src={logo} alt="" className="home-bg-mascot-img" draggable={false} />
      </div>
      <div className="hero-container home-dashboard">
        <header className="home-greeting">
          <h1 className="home-greeting-title">{t('home.greeting', { name: displayName })}</h1>
          <p className="home-greeting-version">
            <AppVersion />
          </p>
        </header>

        <div className="home-actions">
          <button
            type="button"
            className="btn btn-primary home-action-pill"
            id="btn-create-room-direct"
            onClick={handleCreateRoom}
          >
            <AppIcon name="plus-circle" size={18} />
            <span>{t('home.newRoom')}</span>
          </button>
          <button
            type="button"
            className="btn btn-outline home-action-pill"
            id="btn-start-join-flow"
            onClick={handleJoinRoom}
          >
            <AppIcon name="sign-in" size={18} />
            <span>{t('message.ce76754cde67')}</span>
          </button>
          <TooltipButton
            tooltip={t('message.2e84ec959672')}
            aria-label={t('message.2e84ec959672')}
            className="home-circle-icon-btn"
            id="btn-save-invite-direct"
            onClick={() => openModal('saveInvite')}
          >
            <AppIcon name="bookmark-plus" size={16} />
          </TooltipButton>
        </div>

        {!isTauri() && <p className="hero-note">{t('web.platformText')}</p>}
        <SavedRoomsSection />
      </div>
    </section>
  );
};
