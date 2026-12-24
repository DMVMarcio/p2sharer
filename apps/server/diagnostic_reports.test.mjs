import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from './server.mjs';
import {
  createDiagnosticReports,
  LIMITS,
  MAX_REPORT_BYTES,
  senderAddress,
  startReportRetention,
} from './diagnostic_reports.mjs';

const TOKEN = 'fixture-admin-token-for-tests-only';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const DAY = 24 * 60 * 60 * 1000;
const REPORT = {
  app: '1.0.0',
  mode: 'business',
  windows: 'Windows 11 (26100)',
  description: 'the picture froze',
  files: [{ name: 'session-1-2.log', text: 'hello' }],
  unknown: 'dropped',
};

let root;
let server;
let base;
let reports;
let time;

const listen = async (options) => {
  const started = await createWebServer(options);
  await new Promise((resolve) => started.listen(0, '127.0.0.1', resolve));
  return started;
};
const stop = async (running) => {
  running.closeAllConnections();
  await new Promise((resolve) => running.close(resolve));
};
const send = (body = REPORT, headers = {}) =>
  fetch(`${base}/api/diagnostics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-p2sharer-client': '1', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const admin = (path = '', init = {}) => fetch(`${base}/api/admin/diagnostics${path}`, { headers: AUTH, ...init });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'p2sharer-reports-'));
  time = Date.parse('2026-01-01T00:00:00Z');
  reports = createDiagnosticReports(join(root, 'data'), { now: () => time });
  server = await listen({ diagnostics: { reports, adminToken: TOKEN } });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await stop(server);
  await rm(root, { recursive: true, force: true });
});

test('a report is answered with a code and only the administrator can list, read and delete it', async () => {
  const response = await send();
  assert.equal(response.status, 201);
  const { code } = await response.json();
  assert.match(code, /^PS-[A-HJ-NP-Z2-9]{8}$/);

  assert.equal((await admin('', { headers: {} })).status, 401);
  assert.equal((await admin(`/${code}`, { headers: { authorization: 'Bearer wrong' } })).status, 401);
  const list = await (await admin()).json();
  assert.deepEqual(
    list.reports.map((report) => [report.code, report.mode, report.description]),
    [[code, 'business', REPORT.description]],
  );
  const full = await (await admin(`/${code}`)).json();
  assert.deepEqual(full.files, REPORT.files);
  assert.equal('unknown' in full, false);

  assert.equal((await admin(`/${code}`, { method: 'DELETE', headers: AUTH })).status, 200);
  assert.equal((await admin(`/${code}`)).status, 404);
  assert.equal((await admin('/..%2F..%2Fpackage.json')).status, 404);
});

test('reading over the network is off without a token, and the whole API without a store', async () => {
  const closed = await listen({ diagnostics: { reports } });
  const bare = await listen({});
  try {
    const { port } = closed.address();
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/admin/diagnostics`, { headers: AUTH })).status, 404);
    const url = `http://127.0.0.1:${bare.address().port}/api/diagnostics`;
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 405);
  } finally {
    await stop(closed);
    await stop(bare);
  }
});

test('each sender is limited by the hour and by the day', async () => {
  const from = { 'cf-connecting-ip': '203.0.113.7' };
  for (let sent = 0; sent < LIMITS.perHour; sent += 1) assert.equal((await send(REPORT, from)).status, 201);
  const refused = await send(REPORT, from);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get('retry-after')) > 0);
  assert.equal((await send(REPORT, { 'cf-connecting-ip': '203.0.113.8' })).status, 201);

  let taken = LIMITS.perHour;
  for (let hour = 0; hour < 6; hour += 1) {
    time += 61 * 60 * 1000;
    for (let sent = 0; sent < LIMITS.perHour; sent += 1) {
      if ((await send(REPORT, from)).status === 201) taken += 1;
    }
  }
  assert.equal(taken, LIMITS.perDay);
});

test('one IPv6 network counts as one sender, and only a local proxy may name the sender', async () => {
  for (let host = 1; host <= LIMITS.perHour; host += 1) {
    await send(REPORT, { 'cf-connecting-ip': `2001:db8:1:2::${host}` });
  }
  assert.equal((await send(REPORT, { 'cf-connecting-ip': '2001:db8:1:2:aaaa::9' })).status, 429);
  assert.equal((await send(REPORT, { 'cf-connecting-ip': '2001:db8:1:3::1' })).status, 201);
  const request = (remoteAddress) => ({ socket: { remoteAddress }, headers: { 'cf-connecting-ip': '203.0.113.7' } });
  assert.equal(senderAddress(request('127.0.0.1')), '203.0.113.7');
  assert.equal(senderAddress(request('198.51.100.1')), '198.51.100.1');
});

test('what is not a report from the app is refused', async () => {
  const from = (host) => ({ 'cf-connecting-ip': `203.0.113.${host}` });
  assert.equal((await send('not json', from(1))).status, 400);
  assert.equal((await send({ files: [] }, from(2))).status, 400);
  assert.equal((await send(REPORT, { ...from(3), 'content-type': 'text/plain' })).status, 415);
  assert.equal((await send(REPORT, { ...from(4), 'x-p2sharer-client': '0' })).status, 403);
  const huge = { files: [{ name: 'a.log', text: 'x'.repeat(MAX_REPORT_BYTES) }] };
  assert.equal((await send(huge, from(5))).status, 413);
  assert.equal((await fetch(`${base}/api/diagnostics`)).status, 405);
  assert.deepEqual(await reports.list(), []);
});

test('reports are deleted after a month without anyone sending or reading one', async () => {
  await send();
  time += (LIMITS.keptDays - 1) * DAY;
  const { code } = await (await send()).json();
  assert.equal((await readdir(join(root, 'data'))).length, 2);

  time += 2 * DAY;
  const stopRetention = startReportRetention(reports, { interval: 5 });
  try {
    for (let wait = 0; wait < 200 && (await readdir(join(root, 'data'))).length > 1; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    stopRetention();
  }
  const [left, ...others] = await readdir(join(root, 'data'));
  assert.ok(left.includes(code));
  assert.equal(others.length, 0);
});

test('the oldest reports leave first when the storage limit is reached', async () => {
  const small = createDiagnosticReports(join(root, 'small'), { now: () => time, limits: { ...LIMITS, kept: 2 } });
  const codes = [];
  for (let sent = 0; sent < 3; sent += 1) {
    time += 1000;
    codes.push(await small.save(REPORT));
  }
  assert.deepEqual(
    (await small.list()).map((report) => report.code),
    [codes[2], codes[1]],
  );
});
