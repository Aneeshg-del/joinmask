/**
 * Phase 3 comprehensive offline Chrome validation + clean 3x idle 50k benchmark +
 * updated dark/light screenshots.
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
const PREVIEW_PORT = 4193;
const CDP_PORT = 9293;
const APP_URL = `http://127.0.0.1:${PREVIEW_PORT}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
};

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

async function capture(cdp, filename) {
  await sleep(280);
  const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOT_DIR, filename), Buffer.from(res.data, 'base64'));
}

async function waitForVerifyDone(cdp, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const st = await evalVal(cdp, `(() => ({ running: window.__JOINMASK_DEBUG__?.running ?? false, hasReport: Boolean(window.__JOINMASK_DEBUG__?.report), err: document.querySelector('#verify-error')?.textContent ?? null }))()`);
    if (!st.running && (st.hasReport || st.err)) return st;
    await sleep(50);
  }
  throw new Error('Timed out waiting for verification');
}

async function main() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'joinmask-p3-'));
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

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.send('Page.navigate', { url: APP_URL });
    while (!(await evalVal(cdp, `Boolean(document.querySelector('#load-sample-btn'))`))) await sleep(80);

    // Offline mode ON after initial local assets load
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    // ------------------------------------------------------------------
    // PART A: Clean 3-iteration idle 50,000-row benchmark FIRST (zero prior cancelled workers!)
    // ------------------------------------------------------------------
    const rssBaseline = await getProcessTreeRssBytes(chromeProc.pid);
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
    await sleep(450);

    await evalVal(cdp, `document.querySelector('#nav-relationships').click()`);
    await sleep(120);
    while (await evalVal(cdp, `Boolean(document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary'))`)) {
      await evalVal(cdp, `document.querySelector('.suggestion-row[data-confidence="high"] .btn-primary').click()`);
      await sleep(80);
    }
    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(100);
    await evalVal(cdp, `(() => {
      const nt = document.querySelector('#null-tokens');
      nt.value = 'NULL,N/A';
      nt.dispatchEvent(new Event('change'));
    })()`);
    await sleep(80);

    const benchRuns = [];
    let peakRssBytes = rssBaseline;
    for (let i = 1; i <= 3; i++) {
      await sleep(400); // settle between runs
      const t0 = Date.now();
      await evalVal(cdp, `document.querySelector('#nav-verify').click(); document.querySelector('#run-verify-btn').click();`);
      await waitForVerifyDone(cdp, 30000);
      const wallMs = Date.now() - t0;
      const rssNow = await getProcessTreeRssBytes(chromeProc.pid);
      if (rssNow > peakRssBytes) peakRssBytes = rssNow;
      const timing = await evalVal(cdp, `window.__JOINMASK_DEBUG__?.report?.timingMs`);
      benchRuns.push({ run: i, wallMs, workerTotalMs: timing.total, parseMs: timing.parse, maskMs: timing.maskAndPseudonymize, serializeMs: timing.serialize, verifyMs: timing.independentVerify, residualMs: timing.residualScan, rssAfterMiB: Number((rssNow / (1024 * 1024)).toFixed(2)) });
    }

    // ------------------------------------------------------------------
    // PART B: Usability, lifecycle, malformed CSV, Unicode, focus, screenshots
    // ------------------------------------------------------------------
    await evalVal(cdp, `document.querySelector('#nav-import').click(); document.querySelector('button.btn-danger')?.click();`);
    await sleep(150);

    // 1. Malformed CSV import check
    const malformedCheck = await evalVal(cdp, `(async () => {
      const input = document.querySelector('#csv-file-input');
      const bad = new File(['id,name\\n1,"unclosed quote\\n'], 'broken.csv', { type: 'text/csv' });
      Object.defineProperty(input, 'files', { value: [bad], configurable: true });
      input.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 150));
      return document.querySelector('#import-error')?.textContent ?? null;
    })()`);

    // 2. Long column/table names + Unicode import check
    const longUnicodeCheck = await evalVal(cdp, `(async () => {
      const input = document.querySelector('#csv-file-input');
      const longCol = 'very_long_descriptive_column_name_for_layout_validation_check_012345';
      const u = new File([\`id,\${longCol}\\n1,"日本語テスト 🚀 café"\\n\`], 'long_unicode_table_name_for_testing_layout.csv', { type: 'text/csv' });
      Object.defineProperty(input, 'files', { value: [u], configurable: true });
      input.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 150));
      return { hasOverflowError: Boolean(document.querySelector('#import-error')), rowText: document.querySelector('tbody tr')?.textContent?.slice(0, 80) ?? null };
    })()`);

    // 3. Reset & load 1-click synthetic sample for crisp dark + light screenshots
    await evalVal(cdp, `document.querySelector('button.btn-danger')?.click()`);
    await sleep(120);
    await evalVal(cdp, `document.querySelector('#load-sample-btn').click()`);
    await sleep(200);
    await capture(cdp, 'p3-01-import-dark.png');

    await evalVal(cdp, `document.querySelector('#nav-relationships').click()`);
    await capture(cdp, 'p3-02-relationships-dark.png');

    // Focus preservation check on tab toggle & unconfirm/reconfirm
    const relLifecycleCheck = await evalVal(cdp, `(() => {
      const cb = document.querySelector('tbody input[type="checkbox"]');
      if (!cb) return { ok: false };
      cb.click(); // unconfirm
      const afterUnconfirm = document.querySelector('tbody .badge')?.textContent;
      const cb2 = document.querySelector('tbody input[type="checkbox"]');
      cb2.click(); // reconfirm
      const afterReconfirm = document.querySelector('tbody .badge')?.textContent;
      return { afterUnconfirm, afterReconfirm, err: document.querySelector('#relationship-error')?.textContent ?? null };
    })()`);

    await evalVal(cdp, `document.querySelector('#nav-masking').click()`);
    await sleep(250);
    await capture(cdp, 'p3-03-masking-dark.png');

    await evalVal(cdp, `document.querySelector('#next-to-verify').click()`);
    await waitForVerifyDone(cdp);
    await capture(cdp, 'p3-04-verify-dark.png');

    // Bound ack -> export
    await evalVal(cdp, `(() => {
      for (const id of ['#ack-dup-pk', '#ack-free-text', '#ack-ambiguous']) {
        const el = document.querySelector(id);
        if (el) { el.checked = true; el.dispatchEvent(new Event('change')); }
      }
      document.querySelector('#run-verify-btn').click();
    })()`);
    await waitForVerifyDone(cdp);
    await evalVal(cdp, `document.querySelector('#next-to-export').click()`);
    await capture(cdp, 'p3-05-export-dark.png');

    // Light theme screenshots (Import + Verify)
    await evalVal(cdp, `document.querySelector('#theme-toggle-btn').click()`);
    await evalVal(cdp, `document.querySelector('#nav-import').click()`);
    await capture(cdp, 'p3-06-import-light.png');
    await evalVal(cdp, `document.querySelector('#nav-export').click()`);
    await capture(cdp, 'p3-07-export-light.png');

    // Keyboard nav focus check
    await evalVal(cdp, `(() => {
      const btn = document.querySelector('#nav-import');
      btn.focus();
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    })()`);
    await sleep(80);
    const kbFocus = await evalVal(cdp, `document.activeElement?.id`);

    // Revocation check
    await evalVal(cdp, `document.querySelector('#nav-verify').click()`);
    await evalVal(cdp, `(() => { const el = document.querySelector('#ack-dup-pk'); el.checked = false; el.dispatchEvent(new Event('change')); })()`);
    await sleep(80);
    const revokeState = await evalVal(cdp, `({ exportAllowed: window.__JOINMASK_DEBUG__?.exportAllowed, outputsCount: window.__JOINMASK_DEBUG__?.outputsCount, review: window.__JOINMASK_DEBUG__?.report?.maskingReview?.status })`);

    const externalRequests = requests.filter((u) => !u.startsWith(APP_URL) && !u.startsWith('blob:') && !u.startsWith('data:'));

    const summary = {
      externalRequestsCount: externalRequests.length,
      failedRequestsCount: failedRequests.length,
      consoleErrors,
      malformedCheck,
      longUnicodeCheck,
      relLifecycleCheck,
      kbFocusAfterArrowDown: kbFocus,
      revokeState,
      benchmark50kIdle: {
        runs: benchRuns,
        medianWallMs: median(benchRuns.map((r) => r.wallMs)),
        maxWallMs: Math.max(...benchRuns.map((r) => r.wallMs)),
        medianWorkerMs: Number(median(benchRuns.map((r) => r.workerTotalMs)).toFixed(2)),
        maxWorkerMs: Math.max(...benchRuns.map((r) => r.workerTotalMs)),
        rssBaselineMiB: Number((rssBaseline / (1024 * 1024)).toFixed(2)),
        peakRssMiB: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
        peakRssDeltaMiB: Number(((peakRssBytes - rssBaseline) / (1024 * 1024)).toFixed(2)),
      },
    };

    writeFileSync(join(ROOT, 'benchmark-phase3.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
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
