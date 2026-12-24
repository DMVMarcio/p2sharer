// Diagnostic reports the desktop app sends when its user asks (docs/diagnostic-reports.md): accepted with
// limits per address and per day, kept as one JSON file each for a month, and read only by the administrator.
// Sender addresses are never stored; the limiter keeps a keyed hash of them in memory.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_REPORT_BYTES = 1024 * 1024;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const LIMITS = { perHour: 3, perDay: 10, everyonePerDay: 200, kept: 300, keptDays: 30 };
// No 0/O or 1/I: people read these out.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE = /^PS-[A-Z2-9]{8}$/;
const FILE_NAME = /^(\d{13})-(PS-[A-Z2-9]{8})\.json(?:\.tmp)?$/;

export class ReportError extends Error {
  constructor(message, status = 400, retryAfterSeconds) {
    super(message);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Ignored by Git, so a deployment that resets the checkout leaves the reports alone. */
export function defaultReportsDir(environment = process.env) {
  return environment.DIAGNOSTIC_REPORTS_DIR || fileURLToPath(new URL('./reports-data', import.meta.url));
}

/**
 * The sender's address. Behind the reverse proxy every connection comes from this machine and the proxy says
 * who it was for; a connection from anywhere else is who it says it is.
 */
export function senderAddress(request) {
  const direct = request.socket?.remoteAddress ?? 'unknown';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct)) return direct;
  const forwarded = request.headers['x-forwarded-for']?.split(',').at(-1)?.trim();
  return request.headers['cf-connecting-ip'] || request.headers['x-real-ip'] || forwarded || direct;
}

/** One household or machine: an IPv6 sender has a whole /64 to itself. */
function limitKey(address) {
  if (!address.includes(':') || address.startsWith('::ffff:')) return address;
  const [head, tail] = address.split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  const zeros = Array(Math.max(0, 8 - front.length - back.length)).fill('0');
  return [...front, ...zeros, ...back].slice(0, 4).join(':');
}

const text = (value, limit) => (typeof value === 'string' ? value.slice(0, limit) : '');

/** Only the known fields, each within its size; anything else is dropped. */
function cleanReport(body) {
  if (typeof body !== 'object' || body === null || !Array.isArray(body.files)) {
    throw new ReportError('Not a diagnostic report');
  }
  const files = body.files
    .slice(0, 24)
    .filter((file) => /^[\w.-]{1,64}$/.test(file?.name ?? '') && typeof file.text === 'string')
    .map((file) => ({ name: file.name, text: file.text }));
  if (files.length === 0) throw new ReportError('The report has no log in it');
  return {
    app: text(body.app, 40),
    mode: body.mode === 'business' ? 'business' : 'standard',
    windows: text(body.windows, 100),
    description: text(body.description, 4000),
    files,
  };
}

export function createDiagnosticReports(dir, { limits = LIMITS, now = Date.now } = {}) {
  const secret = randomBytes(32);
  const attempts = new Map(); // hashed sender -> times within the last day
  let everyone = [];

  /** Counts an attempt, or throws when the sender (or the day) has had its share. */
  function admit(address) {
    const time = now();
    const recent = (times) => times.filter((then) => time - then < DAY);
    everyone = recent(everyone);
    for (const [key, times] of attempts) {
      if (recent(times).length === 0) attempts.delete(key);
    }
    const key = createHmac('sha256', secret).update(limitKey(address)).digest('base64');
    const mine = recent(attempts.get(key) ?? []);
    const lastHour = mine.filter((then) => time - then < HOUR);
    const refuse = (oldest, window) =>
      new ReportError('Too many reports. Try again later', 429, Math.ceil((oldest + window - time) / 1000));
    if (lastHour.length >= limits.perHour) throw refuse(lastHour[0], HOUR);
    if (mine.length >= limits.perDay) throw refuse(mine[0], DAY);
    if (everyone.length >= limits.everyonePerDay) throw refuse(everyone[0], DAY);
    attempts.set(key, [...mine, time]);
    everyone.push(time);
  }

  /** Stored reports, newest first. */
  async function entries() {
    const names = await readdir(dir).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return names
      .map((name) => FILE_NAME.exec(name))
      .filter(Boolean)
      .map(([name, time, code]) => ({ name, time: Number(time), code, partial: name.endsWith('.tmp') }))
      .sort((a, b) => b.time - a.time);
  }

  /** Deletes what is past its month, and the oldest ones beyond the storage limit. */
  async function prune() {
    const old = (await entries()).filter(
      (entry, index) => index >= limits.kept || now() - entry.time > limits.keptDays * DAY,
    );
    await Promise.all(old.map((entry) => rm(join(dir, entry.name), { force: true })));
    return old.length;
  }

  async function save(body) {
    const report = cleanReport(body);
    const code = `PS-${Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')}`;
    const time = now();
    const file = join(dir, `${time}-${code}.json`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // Renamed into place, so a reader never sees half a report.
    await writeFile(`${file}.tmp`, JSON.stringify({ code, receivedAt: new Date(time).toISOString(), ...report }), {
      mode: 0o600,
    });
    await rename(`${file}.tmp`, file);
    await prune();
    return code;
  }

  async function find(code) {
    const entry = CODE.test(code)
      ? (await entries()).find(
          (stored) => stored.code === code && !stored.partial && now() - stored.time <= limits.keptDays * DAY,
        )
      : undefined;
    if (!entry) throw new ReportError('No report with that code', 404);
    return join(dir, entry.name);
  }

  return {
    admit,
    prune,
    save,
    async list() {
      await prune();
      const stored = (await entries()).filter((entry) => !entry.partial);
      return Promise.all(
        stored.map(async (entry) => {
          const file = join(dir, entry.name);
          const { code, receivedAt, app, mode, windows, description } = JSON.parse(await readFile(file, 'utf8'));
          return { code, receivedAt, app, mode, windows, description, bytes: (await stat(file)).size };
        }),
      );
    },
    read: async (code) => JSON.parse(await readFile(await find(code), 'utf8')),
    remove: async (code) => rm(await find(code)),
  };
}

/** Deletes expired reports on its own, even when nobody sends or reads one. */
export function startReportRetention(reports, { interval = HOUR, onError = console.error } = {}) {
  const run = () => reports.prune().catch((error) => onError('Could not delete expired reports:', error.message));
  void run();
  const timer = setInterval(run, interval);
  timer.unref();
  return () => clearInterval(timer);
}

async function readJson(request) {
  if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw new ReportError('Send JSON', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    // The rest is read and dropped, so the sender still gets the answer instead of a broken connection.
    if (size <= MAX_REPORT_BYTES) chunks.push(chunk);
    else if (size > MAX_REPORT_BYTES * 8) throw new ReportError('The report is too large', 413);
  }
  if (size > MAX_REPORT_BYTES) throw new ReportError('The report is too large', 413);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ReportError('Not valid JSON');
  }
}

function isAdmin(request, adminToken) {
  const digest = (value) => createHash('sha256').update(value).digest();
  const given = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
  return Boolean(given) && timingSafeEqual(digest(given), digest(adminToken));
}

/**
 * Answers `/api/diagnostics` (from the app) and `/api/admin/diagnostics[/code]` (for the administrator, and
 * only when a token is configured). Returns null for any other request.
 */
export function createDiagnosticReportHandler({ reports, adminToken = '' } = {}) {
  const answer = async (request, path) => {
    const { method } = request;
    if (path === '/api/diagnostics') {
      if (method !== 'POST') return { status: 405, headers: { Allow: 'POST' }, body: { error: 'Method not allowed' } };
      if (request.headers['x-p2sharer-client'] !== '1') {
        return { status: 403, body: { error: 'Client verification required' } };
      }
      reports.admit(senderAddress(request));
      return { status: 201, body: { code: await reports.save(await readJson(request)) } };
    }
    if (!isAdmin(request, adminToken)) return { status: 401, body: { error: 'Administrator token required' } };
    const code = path.slice('/api/admin/diagnostics/'.length);
    if (!code && method === 'GET') return { status: 200, body: { reports: await reports.list() } };
    if (code && method === 'GET') return { status: 200, body: await reports.read(code) };
    if (code && method === 'DELETE') {
      await reports.remove(code);
      return { status: 200, body: { removed: code } };
    }
    return { status: 405, headers: { Allow: code ? 'GET, DELETE' : 'GET' }, body: { error: 'Method not allowed' } };
  };

  return async (request) => {
    const path = (request.url ?? '').split('?')[0];
    const admin = path === '/api/admin/diagnostics' || path.startsWith('/api/admin/diagnostics/');
    if (!reports || !(path === '/api/diagnostics' || (admin && adminToken))) return null;
    try {
      return await answer(request, path);
    } catch (error) {
      if (!(error instanceof ReportError)) {
        console.error('Diagnostic report request failed:', error.message);
        return { status: 500, body: { error: 'Server error' } };
      }
      const headers = error.retryAfterSeconds ? { 'Retry-After': String(error.retryAfterSeconds) } : undefined;
      return { status: error.status, headers, body: { error: error.message } };
    }
  };
}
