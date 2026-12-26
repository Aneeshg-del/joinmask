import { icons } from '../icons';
import { getOrCreateReportBlobUrl, isExportStrictlyAllowed, type StudioState } from '../state';

export interface ExportViewHandlers {
  onBackToVerify: () => void;
  onResetSession: () => void;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function renderExportView(state: StudioState, handlers: ExportViewHandlers): HTMLElement {
  const frag = document.createElement('div');
  frag.className = 'view-enter';

  const header = document.createElement('div');
  header.className = 'view-header';
  const hLeft = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.textContent = 'Export Outputs & Shareable Report';
  const sub = document.createElement('p');
  sub.textContent = 'Masked CSV files are released only when integrity passes, zero confirmed residuals remain, and all required acknowledgments are bound.';
  hLeft.append(h1, sub);
  header.append(hLeft);
  frag.append(header);

  const report = state.report;
  const exportAllowed = isExportStrictlyAllowed(state);

  if (!report) {
    const empty = document.createElement('section');
    empty.className = 'section';
    empty.innerHTML = '<div class="empty-state">No verification run yet. Complete the Verify workspace before exporting.</div>';
    frag.append(empty);
    return frag;
  }

  // Gate Status Banner
  const gateBanner = document.createElement('div');
  gateBanner.className = `banner ${exportAllowed ? 'banner-pass' : 'banner-fail'}`;
  gateBanner.id = 'export-gate-banner';
  gateBanner.append(
    exportAllowed ? icons.check() : icons.alert(),
    document.createTextNode(
      exportAllowed
        ? 'Export Allowed — integrity checks passed, zero confirmed residuals detected, and all required acknowledgments are fulfilled for this run.'
        : 'Export Blocked (fail-closed) — no masked CSV buffers were released from the Web Worker.'
    )
  );
  frag.append(gateBanner);

  // Masked CSV Downloads
  const csvSec = document.createElement('section');
  csvSec.className = 'section';
  const ch = document.createElement('div');
  ch.className = 'section-header';
  const ct = document.createElement('h2');
  ct.textContent = 'Masked CSV Files';
  const cb = document.createElement('span');
  cb.id = 'export-status-badge';
  cb.className = exportAllowed ? 'badge badge-pass' : 'badge badge-fail';
  cb.textContent = exportAllowed ? 'ALLOWED' : 'BLOCKED';
  ch.append(ct, cb);
  csvSec.append(ch);

  if (exportAllowed) {
    const grid = document.createElement('div');
    grid.className = 'download-grid';
    for (const out of state.outputs) {
      const card = document.createElement('div');
      card.className = 'download-card';
      const info = document.createElement('div');
      const fn = document.createElement('div');
      fn.className = 'mono';
      fn.style.fontWeight = '600';
      fn.textContent = out.fileName;
      const meta = document.createElement('div');
      meta.className = 'section-sub';
      meta.textContent = `${out.rowCount.toLocaleString()} rows · ${fmtBytes(out.byteLength)}`;
      info.append(fn, meta);

      const dl = document.createElement('a');
      dl.href = out.url;
      dl.download = out.fileName;
      dl.className = 'btn btn-primary btn-sm download-btn';
      dl.append(icons.download(), document.createTextNode('Download'));
      card.append(info, dl);
      grid.append(card);
    }
    csvSec.append(grid);
  } else {
    const msg = document.createElement('div');
    msg.className = 'empty-state';
    msg.textContent =
      report.maskingReview.reasons.join(' ') ||
      report.integrity.failures.join(' ') ||
      'Resolve blocking findings in Masking or Verify and re-run.';
    csvSec.append(msg);
  }
  frag.append(csvSec);

  // Shareable Generic-Label Integrity & Review Report (excludes runFingerprint by default)
  const reportJson = JSON.stringify(report, null, 2);
  const repSec = document.createElement('section');
  repSec.className = 'section';
  const rh = document.createElement('div');
  rh.className = 'section-header';
  const rt = document.createElement('h2');
  rt.textContent = 'Shareable Integrity Report (generic_labels_v1)';

  const rBtns = document.createElement('div');
  rBtns.style.display = 'flex';
  rBtns.style.gap = '8px';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-sm';
  copyBtn.textContent = 'Copy JSON';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(reportJson);
      copyBtn.textContent = 'Copied';
      setTimeout(() => (copyBtn.textContent = 'Copy JSON'), 1500);
    } catch {
      copyBtn.textContent = 'Copy unavailable';
    }
  });

  const dlRep = document.createElement('a');
  const repUrl = getOrCreateReportBlobUrl(state, reportJson);
  dlRep.href = repUrl;
  dlRep.download = 'joinmask-verification-report.json';
  dlRep.className = 'btn btn-sm';
  dlRep.id = 'download-report-btn';
  dlRep.append(icons.download(), document.createTextNode('Download Report JSON'));

  rBtns.append(copyBtn, dlRep);
  rh.append(rt, rBtns);
  repSec.append(rh);

  const note = document.createElement('p');
  note.className = 'section-sub';
  note.style.margin = '0 0 10px';
  note.textContent =
    'Excludes input-derived approval fingerprints, original filenames, file paths, table/column/domain names, null marker strings, and raw source values.';
  repSec.append(note);

  const pre = document.createElement('pre');
  pre.className = 'json-box';
  pre.id = 'shareable-report-json';
  pre.textContent = reportJson;
  repSec.append(pre);
  frag.append(repSec);

  // Privacy hygiene note
  const foot = document.createElement('div');
  foot.className = 'footer-nav';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'btn';
  backBtn.textContent = '← Back to Verify';
  backBtn.addEventListener('click', handlers.onBackToVerify);
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'btn btn-danger';
  resetBtn.append(icons.trash(), document.createTextNode('Clear Session Memory'));
  resetBtn.addEventListener('click', handlers.onResetSession);
  foot.append(backBtn, resetBtn);
  frag.append(foot);

  return frag;
}
