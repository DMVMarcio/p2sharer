import { initializeAppRuntime } from './core/app_runtime';
import { StreamPointerOverlay } from './components/room/stream/StreamPointerOverlay';
import React from 'react';
import { reactErrorHandlers } from './core/logger';
import ReactDOM from 'react-dom/client';
import App from './App';
import { AppContextMenu } from './components/common/overlays/AppContextMenu';
import '@fontsource-variable/plus-jakarta-sans/wght.css';
import '@fontsource-variable/jetbrains-mono/wght.css';
import './style.css';
import './components/room/stream/stream_pointer.css';
import './apps/apps.css';
import { initializeLanguage } from './i18n';

// Defer decorative nickname font sheets until idle so startup stays light.
const loadDecorativeFonts = () => {
  void import('./core/profile/nickname_fonts').catch(() => {});
};
if (typeof requestIdleCallback === 'function') {
  requestIdleCallback(loadDecorativeFonts, { timeout: 2500 });
} else {
  setTimeout(loadDecorativeFonts, 1000);
}

// Initialize global WebRTC SDP bitrate munging at startup before any peer connection is created
initializeAppRuntime();

if (new URLSearchParams(window.location.search).has('pointerOverlay'))
  document.documentElement.classList.add('stream-pointer-desktop');

const syncWindowVisibility = () => {
  document.documentElement.classList.toggle('window-hidden', document.hidden);
};
syncWindowVisibility();
document.addEventListener('visibilitychange', syncWindowVisibility);

const rootElement = document.getElementById('root');
void initializeLanguage().then(() => {
  if (rootElement) {
    ReactDOM.createRoot(rootElement, reactErrorHandlers).render(
      <React.StrictMode>
        {new URLSearchParams(window.location.search).has('pointerOverlay') ? (
          <StreamPointerOverlay />
        ) : (
          <AppContextMenu>
            <App />
          </AppContextMenu>
        )}
      </React.StrictMode>,
    );
  }
});
