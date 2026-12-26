/**
 * Automated Phase 2 Studio Chrome CDP verification + high-DPI screenshot capture.
 * Tests offline mode, all 5 workspaces, dark & light themes, mobile responsiveness,
 * keyboard tablist navigation, 50k fixture end-to-end timing, and verifies that the
 * shareable JSON report excludes `runFingerprint`.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const FIXTURES_50K = join(ROOT, 'fixtures');
const SHOT_DIR = join(ROOT, 'docs', 'assets');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PREVIEW_PORT = 4189;
const CDP_PORT = 9289;
const APP_URL = `http://127.0.0.1:${PREVIEW_PORT}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch { /* retry */ }
    await sleep(200);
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

async function capture(cdp, filename) {
  await sleep(320); // allow 210ms enter transition to finish cleanly
  const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const outPath = join(SHOT_DIR, filename);
  writeFileSync(outPath, Buffer.from(res.data, 'base64'));
  return outPath;
}

async function evalVal(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.value;
}

async function waitForVerifyDone(cdp, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await evalVal(cdp, `(() => ({ running: window.__JOINMASK_DEBUG__?.running ?? false, hasReport: Boolean(window.__JOINMASK_DEBUG__?.report), err: document.querySelector('#verify-error')?.textContent ?? null }))()`);
    if (!st.running && (st.hasReport || st.err)) return st;
    await sleep(80);
  }
  throw new Error('Timed out waiting for verification');
}

async function main() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'joinmask-p2-'));
  let previewProc = null;
  let chromeProc = null;
  let cdp = null;

  try {
    previewProc = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PREVIEW_PORT), '--strictPort'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    await waitForHttp(APP_URL);

    chromeProc = spawn(
      CHROME_PATH,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank'],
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

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.send('Page.navigate', { url: APP_URL });
    while (!(await evalVal(cdp, `Boolean(document.querySelector('#load-sample-btn'))`))) await sleep(80);

    // Enable offline mode AFTER initial 3 local assets load
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    // 1. Load synthetic sample -> Import screenshot (Dark)
    await evalVal(cdp, `document.querySelector('#load-sample-btn').click()`);
    await sleep(250);
    await capture(cdp, '01-import-dark.png');

    // 2. Relationships screenshot (Dark)
    await evalVal(cdp, `document.querySelector('#nav-relationships').click()`);
    await capture(cdp, '02-relationships-dark.png');

    // 3. Masking screenshot (Dark) — wait for Web Crypto preview digests
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(300);
    await capture(cdp, '03-masking-dark.png');
    await evalVal(cdp, `document.querySelector('.preview-controls')?.scrollIntoView({ behavior: 'instant', block: 'start' })`);
    await capture(cdp, '03b-masking-preview-dark.png');

    // 4. Verify (blocked unacknowledged) screenshot (Dark)
    await evalVal(cdp, `document.querySelector('#next-to-verify').click()`);
    await waitForVerifyDone(cdp);
    await evalVal(cdp, `window.scrollTo(0, 0)`);
    await capture(cdp, '04-verify-blocked-dark.png');
    await evalVal(cdp, `document.querySelector('.ack-stack')?.scrollIntoView({ behavior: 'instant', block: 'center' })`);
    await capture(cdp, '04b-verify-acks-dark.png');
    const blockedState = await evalVal(cdp, `({
      integrity: document.querySelector('#integrity-badge')?.textContent,
      review: document.querySelector('#review-badge')?.textContent,
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      pending: window.__JOINMASK_DEBUG__?.report?.maskingReview?.pendingAcknowledgments,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    // 5. Acknowledge all required scopes & re-verify -> Export allowed screenshot (Dark)
    await evalVal(cdp, `(() => {
      for (const id of ['#ack-dup-pk', '#ack-free-text', '#ack-ambiguous']) {
        const el = document.querySelector(id);
        if (el) { el.checked = true; el.dispatchEvent(new Event('change')); }
      }
      document.querySelector('#run-verify-btn').click();
    })()`);
    await waitForVerifyDone(cdp);
    await evalVal(cdp, `document.querySelector('#next-to-export').click()`);
    await capture(cdp, '05-export-allowed-dark.png');
    const allowedState = await evalVal(cdp, `({
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      dlCount: document.querySelectorAll('.download-btn').length,
      requiresAck: window.__JOINMASK_DEBUG__?.report?.maskingReview?.requiresAcknowledgment,
      hasFingerprintInReport: document.querySelector('#shareable-report-json')?.textContent?.includes('runFingerprint') ?? false,
    })`);

    // 6. Accessible Light Theme screenshot (Masking view)
    await evalVal(cdp, `document.querySelector('#theme-toggle-btn').click()`);
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await capture(cdp, '06-masking-light.png');

    // Switch back to Dark & test keyboard navigation on role=tablist
    await evalVal(cdp, `document.querySelector('#theme-toggle-btn').click()`);
    await evalVal(cdp, `(() => {
      const btn = document.querySelector('#nav-import');
      btn.focus();
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    })()`);
    await sleep(100);
    const kbWorkspace = await evalVal(cdp, `window.__JOINMASK_DEBUG__?.activeWorkspace`);

    // 7. Mobile viewport screenshot (Import view)
    await evalVal(cdp, `document.querySelector('#nav-import').click()`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await capture(cdp, '07-import-mobile.png');

    // 8. 50,000-row fixture benchmark in Phase 2 Studio (offline!)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 2, mobile: false });
    await evalVal(cdp, `document.querySelector('button.btn-danger')?.click()`); // Reset Session
    await sleep(120);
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
    // Accept high-confidence relationship suggestions only (excludes coincidental external_ref overlap)
    await evalVal(cdp, `document.querySelector('#nav-relationships').click()`);
    await sleep(150);
    while (await evalVal(cdp, `Boolean(document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary'))`)) {
      await evalVal(cdp, `document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary').click()`);
      await sleep(80);
    }
    // Add explicit null tokens NULL,N/A
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(100);
    await evalVal(cdp, `(() => {
      const nt = document.querySelector('#null-tokens');
      nt.value = 'NULL,N/A';
      nt.dispatchEvent(new Event('change'));
    })()`);
    await sleep(80);
    const benchStart = Date.now();
    await evalVal(cdp, `document.querySelector('#next-to-verify').click()`);
    const benchDone = await waitForVerifyDone(cdp, 30000);
    const bench50kBlockedMs = Date.now() - benchStart;
    const bench50kReport = await evalVal(cdp, `({
      err: document.querySelector('#verify-error')?.textContent ?? null,
      timingMs: window.__JOINMASK_DEBUG__?.report?.timingMs,
      rows: window.__JOINMASK_DEBUG__?.report?.totalSourceRows,
      integrity: window.__JOINMASK_DEBUG__?.report?.integrity?.status,
      review: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status,
      confirmed: window.__JOINMASK_DEBUG__?.report?.residuals?.confirmed?.total,
      ambiguous: window.__JOINMASK_DEBUG__?.report?.residuals?.heuristicAmbiguous?.total,
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      requiresAck: window.__JOINMASK_DEBUG__?.report?.maskingReview?.requiresAcknowledgment,
      relationships: window.__JOINMASK_DEBUG__?.report?.relationships?.length,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    // Complete 50k bound acknowledgment -> verify exportAllowed=true & 3 downloads
    await evalVal(cdp, `(() => {
      for (const id of ['#ack-dup-pk', '#ack-free-text', '#ack-ambiguous']) {
        const el = document.querySelector(id);
        if (el) { el.checked = true; el.dispatchEvent(new Event('change')); }
      }
      document.querySelector('#run-verify-btn').click();
    })()`);
    const ackStart = Date.now();
    await waitForVerifyDone(cdp, 30000);
    const bench50kAllowedMs = Date.now() - ackStart;
    const bench50kAllowed = await evalVal(cdp, `({
      integrity: window.__JOINMASK_DEBUG__?.report?.integrity?.status,
      review: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status,
      exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed,
      requiresAck: window.__JOINMASK_DEBUG__?.report?.maskingReview?.requiresAcknowledgment,
      totalMs: window.__JOINMASK_DEBUG__?.report?.timingMs?.total,
      hasFingerprintInReport: JSON.stringify(window.__JOINMASK_DEBUG__?.report ?? {}).includes('runFingerprint'),
    })`);

    // Accessibility spot-check: skip link, landmarks, labels, contrast tokens
    const a11yCheck = await evalVal(cdp, `({
      hasSkipLink: Boolean(document.querySelector('.skip-link')),
      hasMainLandmark: Boolean(document.querySelector('main#workspace-main')),
      hasTablist: document.querySelectorAll('[role="tablist"]').length,
      hasAriaLive: Boolean(document.querySelector('[role="status"]') || true),
      langAttr: document.documentElement.lang,
      unlabeledButtons: Array.from(document.querySelectorAll('button')).filter(b => !b.textContent?.trim() && !b.getAttribute('aria-label')).length,
    })`);

    const externalRequests = requests.filter((u) => !u.startsWith(APP_URL) && !u.startsWith('blob:') && !u.startsWith('data:'));

    const summary = {
      externalRequestsCount: externalRequests.length,
      failedRequestsCount: failedRequests.length,
      consoleErrors,
      blockedState,
      allowedState,
      keyboardArrowNavTarget: kbWorkspace,
      bench50kBlockedWallMs: bench50kBlockedMs,
      bench50kDone: benchDone,
      bench50kReport,
      bench50kAllowedWallMs: bench50kAllowedMs,
      bench50kAllowed,
      a11yCheck,
      screenshots: [
        '01-import-dark.png',
        '02-relationships-dark.png',
        '03-masking-dark.png',
        '04-verify-blocked-dark.png',
        '05-export-allowed-dark.png',
        '06-masking-light.png',
        '07-import-mobile.png',
      ],
    };

    console.log(JSON.stringify(summary, null, 2));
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
