/**
 * Targeted Phase 1A Final Review Chrome CDP verification:
 *   1. 50k unacknowledged -> BLOCKED, exportAllowed=false, requiresAcknowledgment=true, 0 downloads
 *   2. 50k bound-acknowledged (all 3 scopes + fingerprint from #1) -> exportAllowed=true, requiresAcknowledgment=false, 3 downloads
 *   3. 150k under default conservative limits -> fails closed (TOO_MANY_ROWS) with 0 downloads
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const FIXTURES_50K = join(ROOT, 'fixtures');
const FIXTURES_150K = join(ROOT, 'fixtures-large');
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

async function runUiScenario(cdp, { label, fixturesDir, uploadFiles, ackDupPk, ackFreeText, ackAmbiguous, nullTokensText }) {
  await cdp.send('Runtime.evaluate', { expression: `delete window.__JOINMASK_LAST_REPORT__` });

  if (uploadFiles) {
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    for (const [selector, fileName] of [
      ['#file-customers', 'customers.csv'],
      ['#file-orders', 'orders.csv'],
      ['#file-support_tickets', 'support_tickets.csv'],
    ]) {
      const node = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
      await cdp.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [join(fixturesDir, fileName)] });
    }
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const nt = document.querySelector('#null-tokens');
        nt.value = ${JSON.stringify(nullTokensText)};
        nt.dispatchEvent(new Event('change'));
      })()`,
    });
    await sleep(100);
  }

  await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      for (const [sel, val] of [['#ack-dup-pk', ${Boolean(ackDupPk)}], ['#ack-free-text', ${Boolean(ackFreeText)}], ['#ack-ambiguous', ${Boolean(ackAmbiguous)}]]) {
        const el = document.querySelector(sel);
        el.checked = val;
        el.dispatchEvent(new Event('change'));
      }
    })()`,
  });
  await sleep(80);

  await cdp.send('Network.emulateNetworkConditions', {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });

  const wallStart = Date.now();
  await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#run-btn').click()` });

  let result = null;
  while (Date.now() - wallStart < 30000) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `({
        hasReport: Boolean(window.__JOINMASK_LAST_REPORT__),
        err: document.querySelector('#error-banner')?.textContent ?? null,
        running: document.querySelector('#run-btn')?.disabled ?? false,
        dlCount: document.querySelectorAll('.download-btn').length,
      })`,
      returnByValue: true,
    });
    const v = res.result.value;
    if (!v.running && (v.hasReport || v.err)) {
      const report = v.hasReport
        ? (await cdp.send('Runtime.evaluate', { expression: `window.__JOINMASK_LAST_REPORT__`, returnByValue: true })).result.value
        : null;
      result = { label, wallMs: Date.now() - wallStart, err: v.err, dlCount: v.dlCount, report };
      break;
    }
    await sleep(80);
  }

  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });

  if (!result) throw new Error(`[${label}] Timed out`);
  return result;
}

async function main() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'joinmask-final-'));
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
    const consoleErrors = [];
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');
    cdp.on('Network.requestWillBeSent', (p) => requests.push(p.request.url));
    cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' ')); });

    await cdp.send('Page.navigate', { url: APP_URL });
    while (true) {
      const ok = await cdp.send('Runtime.evaluate', { expression: `Boolean(document.querySelector('#file-customers'))`, returnByValue: true });
      if (ok.result?.value) break;
      await sleep(100);
    }

    // 1. 50k unacknowledged -> blocked
    const s1 = await runUiScenario(cdp, {
      label: '50k-blocked',
      fixturesDir: FIXTURES_50K,
      uploadFiles: true,
      ackDupPk: false,
      ackFreeText: false,
      ackAmbiguous: false,
      nullTokensText: 'NULL,N/A',
    });

    // 2. Re-run same files with all 3 bound acknowledgments (keeps boundRunFingerprint from s1!)
    const s2 = await runUiScenario(cdp, {
      label: '50k-bound-ack-allowed',
      fixturesDir: FIXTURES_50K,
      uploadFiles: false,
      ackDupPk: true,
      ackFreeText: true,
      ackAmbiguous: true,
      nullTokensText: 'NULL,N/A',
    });

    // 3. 150k under conservative default limits -> fail-closed rejection
    const s3 = await runUiScenario(cdp, {
      label: '150k-default-limit-rejected',
      fixturesDir: FIXTURES_150K,
      uploadFiles: true,
      ackDupPk: false,
      ackFreeText: false,
      ackAmbiguous: false,
      nullTokensText: '',
    });

    writeFileSync(join(ROOT, 'sample-report-blocked.json'), JSON.stringify(s1.report, null, 2) + '\n', 'utf8');
    writeFileSync(join(ROOT, 'sample-report-allowed.json'), JSON.stringify(s2.report, null, 2) + '\n', 'utf8');

    const externalRequests = requests.filter((u) => !u.startsWith(APP_URL) && !u.startsWith('blob:') && !u.startsWith('data:'));
    console.log(JSON.stringify({
      externalRequestsCount: externalRequests.length,
      consoleErrors,
      scenarios: [
        {
          label: s1.label,
          wallMs: s1.wallMs,
          dlCount: s1.dlCount,
          integrity: s1.report.integrity.status,
          review: s1.report.maskingReview.status,
          requiresAcknowledgment: s1.report.maskingReview.requiresAcknowledgment,
          pending: s1.report.maskingReview.pendingAcknowledgments,
          exportAllowed: s1.report.exportAllowed,
        },
        {
          label: s2.label,
          wallMs: s2.wallMs,
          dlCount: s2.dlCount,
          integrity: s2.report.integrity.status,
          review: s2.report.maskingReview.status,
          requiresAcknowledgment: s2.report.maskingReview.requiresAcknowledgment,
          pending: s2.report.maskingReview.pendingAcknowledgments,
          exportAllowed: s2.report.exportAllowed,
          exportedFileLabels: s2.report.exportedFileLabels,
        },
        {
          label: s3.label,
          wallMs: s3.wallMs,
          dlCount: s3.dlCount,
          error: s3.err,
          hasReport: Boolean(s3.report),
        },
      ],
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
