import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { loadWorkspaceEnvironment, deploymentSettings, publicEnvironment } from './tools/environment.mjs';

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async ({ mode }) => {
  const settings = deploymentSettings(loadWorkspaceEnvironment(mode), mode);
  return {
    define: publicEnvironment(settings),
    plugins: [react()],

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: 'ws',
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        // 3. tell Vite to ignore watching `src-tauri`
        ignored: ['**/src-tauri/**'],
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/@trystero-p2p') || id.includes('node_modules/trystero')) {
              return 'trystero';
            }
            if (id.includes('node_modules/@tauri-apps')) {
              return 'tauri';
            }
            if (
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/scheduler/') ||
              id.includes('node_modules/react-router/')
            ) {
              return 'react-vendor';
            }
            if (id.includes('node_modules/lowlight/') || id.includes('node_modules/highlight.js/')) {
              return 'syntax-highlight';
            }
          },
        },
      },
    },
  };
});
