/**
 * Focused Phase 2.1 Chrome CDP verification:
 * - Offline mode (`connect-src 'none'` + Network offline)
 * - P0-2: Approve -> verify -> export (3 downloads) -> uncheck ack -> 0 downloads, BLOCKED
 * - P1-4: Preflight oversized file rejected WITHOUT calling file.arrayBuffer()
 * - P1-5: Cancel during 50k run & monotonic session/gen counters across reset
 * - P2-7: Masking preview hides dropped raw values by default; report Blob URL revoked on nav away
 * - 50k offline benchmark + Chrome RSS delta comparison against Phase 2 baseline
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const FIXTURES_50K = join(ROOT, 'fixtures');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PREVIEW_PORT = 4191;
const CDP_PORT = 9291;
const APP_URL = `http://127.0.0.1:${PREVIEW_PORT}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();
  const openPromise = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
      return;
    }
    if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  });
  return {
    ready: () => openPromise,
    send: (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    on: (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close: () => ws.close(),
  };
}

function getProcessTreeRssBytes(rootPid) {
  return new Promise((resolve) => {
    const ps = spawn('ps', ['-axo', 'pid=,ppid=,rss=']);
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.on('close', () => {
      const rows = out
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter((arr) => arr.length === 3 && arr.every((n) => !Number.isNaN(n)));
      const byParent = new Map();
      const rssByPid = new Map();
      for (const [pid, ppid, rssKb] of rows) {
        rssByPid.set(pid, rssKb * 1024);
        if (!byParent.has(ppid)) byParent.set(ppid, []);
        byParent.get(ppid).push(pid);
      }
      let total = 0;
      const stack = [rootPid];
      const visited = new Set();
      while (stack.length > 0) {
        const cur = stack.pop();
        if (visited.has(cur)) continue;
        visited.add(cur);
        total += rssByPid.get(cur) ?? 0;
        for (const child of byParent.get(cur) ?? []) stack.push(child);
      }
      resolve(total);
    });
  });
}

async function evalVal(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.value;
}

async function waitForVerifyDone(cdp, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await evalVal(cdp, `(() => ({ running: window.__JOINMASK_DEBUG__?.running ?? false, hasReport: Boolean(window.__JOINMASK_DEBUG__?.report), err: document.querySelector('#verify-error')?.textContent ?? null }))()`);
    if (!st.running && (st.hasReport || st.err)) return st;
    await sleep(60);
  }
  throw new Error('Timed out waiting for verification');
}

async function main() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'joinmask-p21-'));
  let previewProc = null;
  let chromeProc = null;
  let cdp = null;

  try {
    previewProc = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PREVIEW_PORT), '--strictPort'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHttp(APP_URL);

    chromeProc = spawn(
      CHROME_PATH,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--enable-precise-memory-info', '--disable-background-networking', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const targets = await (await waitForHttp(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
    cdp = createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready();

    const requests = [];
    const failedRequests = [];
    const consoleErrors = [];
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');
    cdp.on('Network.requestWillBeSent', (p) => requests.push(p.request.url));
    cdp.on('Network.loadingFailed', (p) => failedRequests.push({ id: p.requestId, reason: p.errorText }));
    cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' ')); });
    cdp.on('Runtime.exceptionThrown', (p) => consoleErrors.push(p.exceptionDetails.text));

    await cdp.send('Page.navigate', { url: APP_URL });
    while (!(await evalVal(cdp, `Boolean(document.querySelector('#load-sample-btn'))`))) await sleep(80);

    // Offline mode ON after initial local assets load
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    const rssBaseline = await getProcessTreeRssBytes(chromeProc.pid);

    // 1. P1-4 Preflight oversized rejection WITHOUT calling arrayBuffer()
    const preflightCheck = await evalVal(cdp, `(() => {
      let readCalls = 0;
      const input = document.querySelector('#csv-file-input');
      const fakeOversized = new File(['a,b\\n1,2\\n'], 'huge.csv', { type: 'text/csv' });
      Object.defineProperty(fakeOversized, 'size', { value: 11 * 1024 * 1024 });
      fakeOversized.arrayBuffer = async () => { readCalls++; return new ArrayBuffer(0); };
      const dt = new DataTransfer();
      // Bypass DataTransfer cloning by overriding input.files directly
      Object.defineProperty(input, 'files', { value: [fakeOversized], configurable: true });
      input.dispatchEvent(new Event('change'));
      return { readCalls, err: document.querySelector('#import-error')?.textContent ?? null };
    })()`);

    // 2. Load sample -> check P2-7 preview hides raw dropped values & tooltips by default
    await evalVal(cdp, `document.querySelector('#load-sample-btn').click()`);
    await sleep(150);
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(250);
    const previewHygiene = await evalVal(cdp, `(() => {
      const droppedCells = Array.from(document.querySelectorAll('.cell-dropped')).map(e => e.textContent);
      const pseudoTitles = Array.from(document.querySelectorAll('.cell-pseudo')).map(e => e.getAttribute('title'));
      return {
        allDroppedMasked: droppedCells.length > 0 && droppedCells.every(t => t === '[DROPPED]'),
        noRawTooltip: pseudoTitles.length > 0 && pseudoTitles.every(t => t && !t.includes('Before:')),
        droppedSample: droppedCells[0] ?? null,
        tooltipSample: pseudoTitles[0] ?? null,
      };
    })()`);

    // 3. P0-2 Approve -> verify -> export -> uncheck ack -> verify 0 downloads remain!
    await evalVal(cdp, `document.querySelector('#next-to-verify').click()`);
    await waitForVerifyDone(cdp);
    await evalVal(cdp, `(() => {
      for (const id of ['#ack-dup-pk', '#ack-free-text', '#ack-ambiguous']) {
        const el = document.querySelector(id);
        if (el) { el.checked = true; el.dispatchEvent(new Event('change')); }
      }
      document.querySelector('#run-verify-btn').click();
    })()`);
    await waitForVerifyDone(cdp);
    await evalVal(cdp, `document.querySelector('#next-to-export').click()`);
    await sleep(120);
    const beforeWithdraw = await evalVal(cdp, `({
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      outputsCount: window.__JOINMASK_DEBUG__?.outputsCount,
      dlCount: document.querySelectorAll('.download-btn').length,
      reportBlobActiveOnExport: window.__JOINMASK_DEBUG__?.reportBlobUrlActive,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    // Navigate back to Verify -> assert report Blob URL was revoked!
    await evalVal(cdp, `document.querySelector('#nav-verify').click()`);
    await sleep(80);
    const reportBlobAfterNav = await evalVal(cdp, `window.__JOINMASK_DEBUG__?.reportBlobUrlActive`);

    // Uncheck duplicatePrimaryKeys acknowledgment -> immediate revocation!
    await evalVal(cdp, `(() => {
      const el = document.querySelector('#ack-dup-pk');
      el.checked = false;
      el.dispatchEvent(new Event('change'));
    })()`);
    await sleep(80);
    await evalVal(cdp, `document.querySelector('#next-to-export').click()`);
    await sleep(80);
    const afterWithdraw = await evalVal(cdp, `({
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      outputsCount: window.__JOINMASK_DEBUG__?.outputsCount,
      dlCount: document.querySelectorAll('.download-btn').length,
      reviewStatus: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status,
    })`);

    // 4. P1-5 Reset Session -> verify monotonic sessionId & importGeneration incremented!
    const preReset = await evalVal(cdp, `({ sessionId: window.__JOINMASK_DEBUG__?.sessionId, importGen: window.__JOINMASK_DEBUG__?.importGeneration, previewGen: window.__JOINMASK_DEBUG__?.previewGeneration })`);
    await evalVal(cdp, `document.querySelector('#nav-import').click()`);
    await sleep(60);
    await evalVal(cdp, `document.querySelector('button.btn-danger')?.click()`);
    await sleep(100);
    const postReset = await evalVal(cdp, `({ sessionId: window.__JOINMASK_DEBUG__?.sessionId, importGen: window.__JOINMASK_DEBUG__?.importGeneration, previewGen: window.__JOINMASK_DEBUG__?.previewGeneration, hasReport: Boolean(window.__JOINMASK_DEBUG__?.report), outputsCount: window.__JOINMASK_DEBUG__?.outputsCount })`);

    // 5. 50,000-row benchmark + Cancel/restart check + Chrome RSS delta
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const fileInput = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#csv-file-input' });
    await cdp.send('DOM.setFileInputFiles', {
      nodeId: fileInput.nodeId,
      files: [
        join(FIXTURES_50K, 'customers.csv'),
        join(FIXTURES_50K, 'orders.csv'),
        join(FIXTURES_50K, 'support_tickets.csv'),
      ],
    });
    await sleep(400);
    await evalVal(cdp, `document.querySelector('#nav-relationships').click()`);
    await sleep(100);
    while (await evalVal(cdp, `Boolean(document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary'))`)) {
      await evalVal(cdp, `document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary').click()`);
      await sleep(70);
    }
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(80);
    await evalVal(cdp, `(() => {
      const nt = document.querySelector('#null-tokens');
      nt.value = 'NULL,N/A';
      nt.dispatchEvent(new Event('change'));
    })()`);
    await sleep(60);

    // Start run then immediately cancel
    await evalVal(cdp, `document.querySelector('#next-to-verify').click()`);
    await sleep(15);
    await evalVal(cdp, `document.querySelector('#cancel-run-btn')?.click()`);
    await sleep(150);
    const cancelCheck = await evalVal(cdp, `({
      running: window.__JOINMASK_DEBUG__?.running,
      cancelledCount: window.__JOINMASK_DEBUG__?.cancelledCount,
      hasReport: Boolean(window.__JOINMASK_DEBUG__?.report),
      outputsCount: window.__JOINMASK_DEBUG__?.outputsCount,
    })`);

    // Now full 50k run (blocked) -> bound acks -> allowed
    const s1Start = Date.now();
    await evalVal(cdp, `document.querySelector('#run-verify-btn').click()`);
    await waitForVerifyDone(cdp, 30000);
    const s1WallMs = Date.now() - s1Start;
    const rssAfter50k = await getProcessTreeRssBytes(chromeProc.pid);
    const s1Report = await evalVal(cdp, `({
      timingMs: window.__JOINMASK_DEBUG__?.report?.timingMs,
      rows: window.__JOINMASK_DEBUG__?.report?.totalSourceRows,
      integrity: window.__JOINMASK_DEBUG__?.report?.integrity?.status,
      review: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status,
      confirmed: window.__JOINMASK_DEBUG__?.report?.residuals?.confirmed?.total,
      ambiguous: window.__JOINMASK_DEBUG__?.report?.residuals?.heuristicAmbiguous?.total,
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    await evalVal(cdp, `(() => {
      for (const id of ['#ack-dup-pk', '#ack-free-text', '#ack-ambiguous']) {
        const el = document.querySelector(id);
        if (el) { el.checked = true; el.dispatchEvent(new Event('change')); }
      }
      document.querySelector('#run-verify-btn').click();
    })()`);
    const s2Start = Date.now();
    await waitForVerifyDone(cdp, 30000);
    const s2WallMs = Date.now() - s2Start;
    const s2Report = await evalVal(cdp, `({
      timingMs: window.__JOINMASK_DEBUG__?.report?.timingMs,
      integrity: window.__JOINMASK_DEBUG__?.report?.integrity?.status,
      review: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status,
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      requiresAck: window.__JOINMASK_DEBUG__?.report?.maskingReview?.requiresAcknowledgment,
      outputsCount: window.__JOINMASK_DEBUG__?.outputsCount,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    const externalRequests = requests.filter((u) => !u.startsWith(APP_URL) && !u.startsWith('blob:') && !u.startsWith('data:'));

    console.log(JSON.stringify({
      externalRequestsCount: externalRequests.length,
      failedRequestsCount: failedRequests.length,
      consoleErrors,
      preflightCheck,
      previewHygiene,
      revocationFlow: { beforeWithdraw, reportBlobAfterNav, afterWithdraw },
      monotonicReset: { preReset, postReset },
      cancelCheck,
      bench50k: {
        blockedWallMs: s1WallMs,
        blocked: s1Report,
        allowedWallMs: s2WallMs,
        allowed: s2Report,
        rssBaselineMiB: Number((rssBaseline / (1024 * 1024)).toFixed(2)),
        rssAfter50kMiB: Number((rssAfter50k / (1024 * 1024)).toFixed(2)),
        rssDeltaMiB: Number(((rssAfter50k - rssBaseline) / (1024 * 1024)).toFixed(2)),
      },
    }, null, 2));
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) chromeProc.kill('SIGTERM');
    if (previewProc) previewProc.kill('SIGTERM');
    await sleep(300);
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
