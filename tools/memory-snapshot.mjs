#!/usr/bin/env node
// Captures a memory breakdown of a running P2Sharer WebView through the Chrome DevTools
// Protocol. Start the app with remote debugging enabled first, for example in PowerShell:
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222'; & "$env:LOCALAPPDATA\P2Sharer\p2sharer.exe"
// Then run: pnpm run memory:snapshot [-- --port 9222] [--gc] [--dump] [--heap <file.heapsnapshot>]
// --dump asks Chromium for a per-allocator breakdown (V8, Blink, PartitionAlloc, Skia, GPU...).
// The report contains sizes and counts only: no room IDs, names, messages or URLs.
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const port = Number(option('--port', '9222'));
const heapFile = option('--heap', null);
const collectGarbage = args.includes('--gc');
const allocatorDump = args.includes('--dump');
const mb = (bytes) => Math.round((bytes / 1048576) * 10) / 10;

async function mainTarget() {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null);
  if (!response?.ok)
    throw new Error(`No DevTools endpoint on port ${port}. Start P2Sharer with --remote-debugging-port=${port}.`);
  const pages = (await response.json()).filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  // The main window has no query string; PiP, overlays and detached apps add one.
  const page = pages.find((target) => !new URL(target.url).search) ?? pages[0];
  if (!page) throw new Error('No page target found.');
  return page;
}

function connect(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  const events = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    } else if (message.method) {
      events.get(message.method)?.(message.params);
    }
  };
  const ready = new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('DevTools WebSocket failed'));
  });
  return {
    ready,
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      }),
    on: (method, handler) => events.set(method, handler),
    close: () => socket.close(),
  };
}

// Runs inside the page: decoded media and surfaces that dominate renderer memory.
const pageSummary = `(() => {
  const imgs = [...document.images];
  const canvases = [...document.querySelectorAll('canvas')];
  const videos = [...document.querySelectorAll('video')];
  const running = typeof document.getAnimations === 'function'
    ? document.getAnimations().filter((animation) => animation.playState === 'running') : [];
  const animationNames = {};
  for (const animation of running) {
    const target = animation.effect && animation.effect.target;
    const owner = target && target.classList ? [...target.classList].slice(0, 2).join('.') : '';
    const key = (animation.animationName || 'transition') + (owner ? ' @ ' + owner : '');
    animationNames[key] = (animationNames[key] || 0) + 1;
  }
  const sum = (items, size) => items.reduce((total, item) => total + size(item), 0);
  return {
    hidden: document.hidden,
    domNodes: document.getElementsByTagName('*').length,
    images: { count: imgs.length, blob: imgs.filter((i) => i.src.startsWith('blob:')).length,
      data: imgs.filter((i) => i.src.startsWith('data:')).length,
      decodedBytes: sum(imgs, (i) => i.naturalWidth * i.naturalHeight * 4) },
    canvases: { count: canvases.length, backingBytes: sum(canvases, (c) => c.width * c.height * 4) },
    videos: { count: videos.length, playing: videos.filter((v) => !v.paused).length,
      frameBytes: sum(videos, (v) => v.videoWidth * v.videoHeight * 4) },
    iframes: document.querySelectorAll('iframe').length,
    runningAnimations: running.length,
    animationNames,
  };
})()`;

async function processMemory() {
  if (process.platform !== 'win32') return null;
  try {
    const script =
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe' OR Name='p2sharer.exe'\" | " +
      "Where-Object { $_.Name -eq 'p2sharer.exe' -or $_.CommandLine -match 'p2sharer' } | " +
      "ForEach-Object { $type = if ($_.Name -eq 'p2sharer.exe') { 'host' } elseif ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] } else { 'browser' }; " +
      '"$type,$($_.PrivatePageCount),$($_.WorkingSetSize)" }';
    const output = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
    const totals = {};
    for (const line of output
      .split('\n')
      .map((entry) => entry.trim())
      .filter(Boolean)) {
      const [type, privateBytes, workingSet] = line.split(',');
      totals[type] ??= { processes: 0, privateBytes: 0, workingSetBytes: 0 };
      totals[type].processes++;
      totals[type].privateBytes += Number(privateBytes);
      totals[type].workingSetBytes += Number(workingSet);
    }
    for (const entry of Object.values(totals)) {
      entry.privateMb = mb(entry.privateBytes);
      entry.workingSetMb = mb(entry.workingSetBytes);
      delete entry.privateBytes;
      delete entry.workingSetBytes;
    }
    return totals;
  } catch {
    return null;
  }
}

const hexBytes = (attribute) => (attribute ? Number.parseInt(attribute.value, 16) : 0);

/** Chromium memory-infra dump, summarized per process by allocator (effective sizes). */
async function chromiumAllocatorDump() {
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browser = connect(version.webSocketDebuggerUrl);
  await browser.ready;
  const events = [];
  const complete = new Promise((resolve) => browser.on('Tracing.tracingComplete', resolve));
  browser.on('Tracing.dataCollected', ({ value }) => events.push(...value));
  await browser.send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], memoryDumpConfig: { triggers: [] } },
  });
  await browser.send('Tracing.requestMemoryDump', { deterministic: true, levelOfDetail: 'detailed' });
  await browser.send('Tracing.end');
  await complete;
  browser.close();
  const names = {};
  for (const event of events) {
    if (event.ph === 'M' && event.name === 'process_name') names[event.pid] = event.args?.name;
  }
  const result = {};
  for (const event of events) {
    const allocators = event.ph === 'v' ? event.args?.dumps?.allocators : null;
    if (!allocators) continue;
    const label = `${names[event.pid] ?? 'process'} ${event.pid}`;
    const entries = Object.entries(allocators)
      .map(([name, node]) => [name, hexBytes(node.attrs?.effective_size) || hexBytes(node.attrs?.size)])
      .filter(([name, bytes]) => bytes >= 1048576 && name.split('/').length <= 2)
      .sort((left, right) => right[1] - left[1])
      .slice(0, 25);
    if (entries.length) result[label] = Object.fromEntries(entries.map(([name, bytes]) => [name, mb(bytes)]));
  }
  return result;
}

async function metrics(client) {
  const { metrics: list } = await client.send('Performance.getMetrics');
  const value = (name) => list.find((metric) => metric.name === name)?.value ?? 0;
  const heap = await client.send('Runtime.getHeapUsage');
  const counters = await client.send('Memory.getDOMCounters');
  return {
    jsHeapUsedMb: mb(heap.usedSize),
    jsHeapTotalMb: mb(heap.totalSize),
    documents: counters.documents,
    domNodes: counters.nodes,
    eventListeners: counters.jsEventListeners,
    layoutObjects: value('LayoutObjects'),
  };
}

async function main() {
  const target = await mainTarget();
  const client = connect(target.webSocketDebuggerUrl);
  await client.ready;
  await client.send('Performance.enable');
  const report = { capturedAt: new Date().toISOString(), processes: await processMemory() };
  report.renderer = await metrics(client);
  const { result } = await client.send('Runtime.evaluate', { expression: pageSummary, returnByValue: true });
  const page = result.value;
  page.images.decodedMb = mb(page.images.decodedBytes);
  page.canvases.backingMb = mb(page.canvases.backingBytes);
  page.videos.frameMb = mb(page.videos.frameBytes);
  delete page.images.decodedBytes;
  delete page.canvases.backingBytes;
  delete page.videos.frameBytes;
  report.page = page;
  if (collectGarbage) {
    await client.send('HeapProfiler.collectGarbage');
    report.afterGc = await metrics(client);
  }
  if (allocatorDump) report.allocators = await chromiumAllocatorDump();
  if (heapFile) {
    const file = createWriteStream(heapFile);
    client.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }) => file.write(chunk));
    await client.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    await new Promise((resolve) => file.end(resolve));
    report.heapSnapshot = heapFile;
  }
  client.close();
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
