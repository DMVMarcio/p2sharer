import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';

const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true });
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'MutationObserver',
  'Event',
  'CustomEvent',
  'localStorage',
])
  globalThis[key] = dom.window[key];
globalThis.getComputedStyle = window.getComputedStyle;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
HTMLElement.prototype.scrollIntoView = () => {};
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const fixture = { sent: [], logs: [], answer: async () => 'PS-ABCD2345' };
globalThis.reportFixture = fixture;
const require = createRequire(import.meta.url);
const mocks = {
  room: `export const roomService = { peers: [{ username: 'Bia' }], pointers: { refreshStreamPointerPermissions() {} },
    voice: {}, remoteControl: { setRemoteControlHostPriorityEnabled() {} } };`,
  'room-hook': 'export const useRoom = () => ({ peers: [] });',
  modal: `export const useModal = () => ({ isClosing: false, closeModal() {} });
    export const modalManager = { getProfileTarget() {}, open() {} };`,
  rooms: `export const savedRooms = { list: async () => [{ name: 'Sala da Ana', password: 'segredo' }],
    subscribe: () => () => {} };`,
  native: `export const isTauri = () => true;
    export class Channel {}
    export class Resource {}
    export const invoke = async (command, args) => {
      const fixture = globalThis.reportFixture;
      if (command === 'write_frontend_log') return void fixture.logs.push(args);
      if (command === 'send_diagnostic_report') { fixture.sent.push(args); return fixture.answer(); }
      return command === 'get_log_file_path' ? 'fixture.log' : { driver_api_available: false };
    };`,
};
const bundle = await build({
  stdin: {
    contents: `export { SettingsModal } from './src/components/modals/settings/SettingsModal.tsx';
      export { setLanguage } from './src/i18n/index.ts';
      export { setPrivateReportTerms } from './src/services/diagnostic_reports.ts';
      export { BusinessDesktopClient, routeShape } from './src/services/business_workspace.ts';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
  plugins: [
    {
      name: 'native-boundaries',
      setup(builder) {
        const targets = [
          [/room_service$/, 'room'],
          [/useRoom$/, 'room-hook'],
          [/useModal$/, 'modal'],
          [/room\/saved_rooms$/, 'rooms'],
          [/platform\/commands\.ts$|@tauri-apps\/api\/core$/, 'native'],
        ];
        for (const [filter, path] of targets)
          builder.onResolve({ filter }, () => ({ path, namespace: 'report-fixture' }));
        builder.onLoad({ filter: /.*/, namespace: 'report-fixture' }, ({ path }) => ({ contents: mocks[path] }));
        builder.onResolve({ filter: /^[^./]/ }, (args) => ({
          path: pathToFileURL(require.resolve(args.path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { SettingsModal, setLanguage, setPrivateReportTerms, BusinessDesktopClient, routeShape } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const { createRoot } = await import('react-dom/client');
const root = createRoot(document.getElementById('root'));
const originalFetch = globalThis.fetch;

beforeEach(() => {
  fixture.sent.length = 0;
  fixture.logs.length = 0;
});
after(async () => {
  await act(async () => root.unmount());
  globalThis.fetch = originalFetch;
  delete globalThis.reportFixture;
  dom.window.close();
});

const button = (text) => [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === text);
const click = (text) => act(async () => button(text).click());

async function openReport(businessMode) {
  await act(async () => {
    root.render(null);
    setLanguage('en');
  });
  await act(async () => root.render(React.createElement(SettingsModal, { businessMode })));
  await click('Diagnostics & logs');
  await act(async () => new Promise((resolve) => setTimeout(resolve, 260)));
  await click('Send report');
}

for (const businessMode of [false, true])
  test(`a report shows its progress and its code in ${businessMode ? 'business' : 'standard'} mode`, async () => {
    let answer;
    fixture.answer = () => new Promise((resolve) => (answer = resolve));
    setPrivateReportTerms('test', ['Projeto Sigiloso']);
    await openReport(businessMode);
    assert.equal(fixture.sent.length, 0, 'opening the dialog sends nothing');

    const field = document.querySelector('#diagnostic-report-description');
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, 'It froze');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Send');
    assert.ok(button('Sending…').disabled);
    assert.ok(button('Cancel').disabled);

    await act(async () => answer('PS-ABCD2345'));
    assert.equal(document.querySelector('[role="status"] .diagnostic-report-code').textContent, 'PS-ABCD2345');
    const [{ endpoint, description, privateTerms }] = fixture.sent;
    assert.match(endpoint, /\/api\/diagnostics$/);
    assert.equal(description, 'It froze');
    for (const term of ['Bia', 'Sala da Ana', 'segredo', 'Projeto Sigiloso']) assert.ok(privateTerms.includes(term));
  });

test('a failed report says why, keeps the description and can be sent again', async () => {
  const reasons = [
    ['limited', /Too many reports/],
    ['offline', /Could not reach the server/],
    ['anything else', /could not be sent/],
  ];
  await openReport(false);
  for (const [reason, message] of reasons) {
    fixture.answer = () => Promise.reject(reason);
    await click('Send');
    assert.match(document.querySelector('[role="alert"]').textContent, message);
    assert.ok(document.querySelector('#diagnostic-report-description'));
  }
  fixture.answer = async () => 'PS-WXYZ6789';
  await click('Send');
  assert.equal(document.querySelector('[role="alert"]'), null);
  assert.equal(document.querySelector('.diagnostic-report-code').textContent, 'PS-WXYZ6789');
});

test('a failing workspace request is logged once a minute without what identifies the room or the person', async () => {
  assert.equal(routeShape('/api/v1/rooms/sala-secreta/join?token=abc'), '/api/v1/rooms/:id/join');
  const client = new BusinessDesktopClient('https://work.example.com', 'org-secreta');
  globalThis.fetch = async () => new Response(JSON.stringify({ code: 'expired' }), { status: 401 });
  await assert.rejects(client.pollDesktopSso('token-secreto'));
  await assert.rejects(client.pollDesktopSso('token-secreto'));
  globalThis.fetch = async () => Promise.reject(new TypeError('Failed to fetch'));
  await assert.rejects(client.pollDesktopSso('token-secreto'));

  assert.equal(fixture.logs.length, 2);
  assert.match(fixture.logs[0].message, /401.*expired/);
  assert.match(fixture.logs[1].message, /Failed to fetch/);
  assert.doesNotMatch(JSON.stringify(fixture.logs), /secret/);
});
