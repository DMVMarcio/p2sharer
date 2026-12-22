import { useRoomExit } from './hooks/room/useRoomExit';
import { ContentTransition } from './components/common/ContentTransition';
import React, { Suspense, lazy, useEffect, useState, useSyncExternalStore } from 'react';
import { AppHeader } from './components/header/AppHeader';
import { WindowTitlebar } from './components/header/WindowTitlebar';
import { HomeView } from './components/home/HomeView';
import { UsernameModal } from './components/modals/UsernameModal';
import { ConnectingOverlay } from './components/modals/room/ConnectingOverlay';
import { ToastContainer } from './components/common/feedback/ToastContainer';
import { useRoom } from './hooks/useRoom';
import { useModal } from './hooks/useModal';
import { useAppTheme } from './hooks/useAppTheme';
import { stateStore } from './core/state_store';
import { AppUpdateDialog } from './components/modals/AppUpdateDialog';
import { ReleaseNotesDialog } from './components/modals/ReleaseNotesDialog';
import { startAutomaticUpdateChecks } from './services/app_updates';
import { startRoomDeepLinks } from './services/room_deep_links';
import { startVoiceShortcuts } from './services/voice_shortcuts';
import { startWindowVisibilityTracking } from './core/appearance/appearance_preferences';
import { releaseNotes } from './services/release_notes';
import { isTauri } from '@tauri-apps/api/core';
import { startWebRoomNavigation, type WebRoomNavigation } from './services/web_room_navigation';
import { loadBusinessWorkspaceConfig, type BusinessWorkspaceConfig } from './services/business_workspace';

const RoomView = lazy(() => import('./components/room/RoomView').then((m) => ({ default: m.RoomView })));
const UnsavedRoomDialog = lazy(() =>
  import('./components/modals/room/UnsavedRoomDialog').then((m) => ({ default: m.UnsavedRoomDialog })),
);
const SettingsModal = lazy(() =>
  import('./components/modals/settings/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const ProfileModal = lazy(() => import('./components/modals/ProfileModal').then((m) => ({ default: m.ProfileModal })));
const ScreenPickerModal = lazy(() =>
  import('./components/modals/capture/ScreenPickerModal').then((m) => ({ default: m.ScreenPickerModal })),
);
const BrowserCaptureModal = lazy(() =>
  import('./components/modals/capture/BrowserCaptureModal').then((m) => ({ default: m.BrowserCaptureModal })),
);
const AudioFilterModal = lazy(() =>
  import('./components/modals/AudioFilterModal').then((m) => ({ default: m.AudioFilterModal })),
);
const CreateRoomModal = lazy(() =>
  import('./components/modals/room/CreateRoomModal').then((m) => ({ default: m.CreateRoomModal })),
);
const JoinRoomModal = lazy(() =>
  import('./components/modals/room/JoinRoomModal').then((m) => ({ default: m.JoinRoomModal })),
);
const SaveInviteModal = lazy(() =>
  import('./components/modals/room/SaveInviteModal').then((m) => ({ default: m.SaveInviteModal })),
);
const RoomSecurityModal = lazy(() =>
  import('./components/modals/room/RoomSecurityModal').then((m) => ({ default: m.RoomSecurityModal })),
);
const ExternalLinkModal = lazy(() =>
  import('./components/modals/ExternalLinkModal').then((m) => ({ default: m.ExternalLinkModal })),
);
const AppsModal = lazy(() => import('./components/modals/AppsModal').then((m) => ({ default: m.AppsModal })));
const RemoteControlManagerModal = lazy(() =>
  import('./components/modals/RemoteControlManagerModal').then((m) => ({ default: m.RemoteControlManagerModal })),
);
const P2PConnectionTestModal = lazy(() =>
  import('./components/modals/P2PConnectionTestModal').then((m) => ({ default: m.P2PConnectionTestModal })),
);
const PipView = lazy(() => import('./components/room/video/PipView').then((m) => ({ default: m.PipView })));
const YouTubePipView = lazy(() => import('./apps/youtube/YouTubePipView').then((m) => ({ default: m.YouTubePipView })));
const TwitchPipView = lazy(() => import('./apps/twitch/TwitchPipView').then((m) => ({ default: m.TwitchPipView })));
const RoomAppWindow = lazy(() => import('./apps/RoomAppWindow').then((m) => ({ default: m.RoomAppWindow })));
const BusinessDesktopShell = lazy(() =>
  import('./components/business/BusinessDesktopShell').then((m) => ({ default: m.BusinessDesktopShell })),
);

export const App: React.FC<{ webNavigation?: WebRoomNavigation }> = ({ webNavigation }) => {
  useAppTheme(); // Sets data-theme & data-accent
  const [businessState, setBusinessState] = useState<{
    checked: boolean;
    config: BusinessWorkspaceConfig | null;
  }>({
    checked:
      !isTauri() && typeof window !== 'undefined' && !new URLSearchParams(window.location.search).has('workspace'),
    config: null,
  });

  useEffect(() => {
    if (businessState.checked) return;
    let active = true;
    void loadBusinessWorkspaceConfig().then((config) => {
      if (active) setBusinessState({ checked: true, config });
    });
    return () => {
      active = false;
    };
  }, [businessState.checked]);

  const pipPeerId = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('pip') : null;

  if (pipPeerId) {
    return (
      <Suspense fallback={null}>
        {pipPeerId.startsWith('app-') ? (
          <RoomAppWindow instanceId={pipPeerId.slice(4)} />
        ) : pipPeerId.startsWith('youtube-') ? (
          <YouTubePipView instanceId={pipPeerId.slice('youtube-'.length)} />
        ) : pipPeerId.startsWith('twitch-') ? (
          <TwitchPipView instanceId={pipPeerId.slice('twitch-'.length)} />
        ) : (
          <PipView peerId={pipPeerId} />
        )}
      </Suspense>
    );
  }

  if (!businessState.checked) {
    return null;
  }

  if (businessState.config) {
    return (
      <Suspense fallback={null}>
        <BusinessDesktopShell config={businessState.config} />
      </Suspense>
    );
  }

  return <MainApp webNavigation={webNavigation} />;
};

const MainApp: React.FC<{ webNavigation?: WebRoomNavigation }> = ({ webNavigation }) => {
  const roomExit = useRoomExit();
  const [titlebarVisible, setTitlebarVisible] = useState(false);
  const [homeScrolled, setHomeScrolled] = useState(false);
  const { isInRoom, stopScreenSharing, leaveRoom, isSharingScreen, joinDialogRevision } = useRoom();
  const { openModal, activeModal, modalRevision } = useModal();
  const notesState = useSyncExternalStore(releaseNotes.subscribe, releaseNotes.getSnapshot);

  useEffect(() => {
    if (!notesState.pending) return startAutomaticUpdateChecks();
  }, [notesState.pending]);
  useEffect(startRoomDeepLinks, []);
  useEffect(startVoiceShortcuts, []);
  useEffect(startWindowVisibilityTracking, []);
  useEffect(() => startWebRoomNavigation(roomExit.confirmExit, webNavigation), [roomExit.confirmExit, webNavigation]);
  useEffect(() => setHomeScrolled(false), [isInRoom]);

  useEffect(() => {
    // Check username on initial load
    if (!stateStore.username) {
      openModal('username');
    }

    const handleBeforeUnload = () => {
      if (isSharingScreen) {
        stopScreenSharing();
      }
      leaveRoom();
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [isSharingScreen, stopScreenSharing, leaveRoom]);

  return (
    <>
      <WindowTitlebar onVisibilityChange={setTitlebarVisible} confirmClose={roomExit.confirmExit} />
      <div className={`app-workspace${isInRoom ? '' : ' is-home'}`}>
        <AppHeader
          onLeaveRoom={async () => {
            if (await roomExit.confirmExit()) leaveRoom();
          }}
          showUpdate={!titlebarVisible}
          homeScrolled={homeScrolled}
        />
        <main className="app-main" id="app-main">
          <ContentTransition value={isInRoom ? 'room' : 'home'} className="content-transition-fill">
            {(view) =>
              view === 'room' ? (
                <Suspense fallback={null}>
                  <RoomView
                    onLeaveRoom={async () => {
                      if (await roomExit.confirmExit()) leaveRoom();
                    }}
                  />
                </Suspense>
              ) : (
                <HomeView onScrollChange={setHomeScrolled} />
              )
            }
          </ContentTransition>
        </main>
      </div>

      {/* Modals & Overlays */}
      <Suspense fallback={null}>
        {activeModal === 'profile' && <ProfileModal key={modalRevision} />}
        {activeModal === 'settings' && <SettingsModal />}
        {activeModal === 'screenPicker' && (isTauri() ? <ScreenPickerModal /> : <BrowserCaptureModal />)}
        {activeModal === 'username' && <UsernameModal />}
        {activeModal === 'audioFilter' && <AudioFilterModal />}
        {activeModal === 'createRoom' && <CreateRoomModal />}
        {activeModal === 'joinRoom' && <JoinRoomModal key={`${modalRevision}:${joinDialogRevision}`} />}
        {activeModal === 'saveInvite' && <SaveInviteModal />}
        {activeModal === 'roomSecurity' && <RoomSecurityModal />}
        {activeModal === 'externalLink' && <ExternalLinkModal />}
        {activeModal === 'apps' && <AppsModal />}
        {activeModal === 'remoteControlManager' && <RemoteControlManagerModal />}
        {activeModal === 'p2pTest' && <P2PConnectionTestModal />}
        {roomExit.pending && <UnsavedRoomDialog busy={roomExit.busy} onDecision={roomExit.decide} />}
      </Suspense>
      <ConnectingOverlay />
      <AppUpdateDialog />
      <ReleaseNotesDialog blocked={roomExit.pending} />

      {/* Global Notifications */}
      <ToastContainer />
    </>
  );
};

export default App;
