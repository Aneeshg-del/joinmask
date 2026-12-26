import { icons } from '../icons';
import { isExportStrictlyAllowed, type StudioState } from '../state';

export interface VerifyViewHandlers {
  onRun: () => void;
  onCancel: () => void;
  onToggleAck: (scope: 'duplicatePrimaryKeys' | 'unreviewedRetainedFreeText' | 'ambiguousResiduals', checked: boolean) => void;
  onBack: () => void;
  onGoExport: () => void;
}

const ACK_LABELS: Record<'duplicatePrimaryKeys' | 'unreviewedRetainedFreeText' | 'ambiguousResiduals', { title: string; desc: string; id: string }> = {
  duplicatePrimaryKeys: {
    id: 'ack-dup-pk',
    title: 'Acknowledge duplicate primary-key ambiguity',
    desc: 'Pre-existing duplicate primary keys create ambiguous joins in downstream systems. Confirm you reviewed this.',
  },
  unreviewedRetainedFreeText: {
    id: 'ack-free-text',
    title: 'Acknowledge unreviewed retained columns',
    desc: 'Retained columns not explicitly marked reviewed (including free text or unfamiliar fields) may expose sensitive values.',
  },
  ambiguousResiduals: {
    id: 'ack-ambiguous',
    title: 'Acknowledge heuristic / ambiguous numeric matches',
    desc: 'Short numeric source identifiers matched inside free text (may be invoice/ticket numbers or real leaks).',
  },
};

export function renderVerifyView(state: StudioState, handlers: VerifyViewHandlers): HTMLElement {
  const frag = document.createElement('div');
  frag.className = 'view-enter';

  const header = document.createElement('div');
  header.className = 'view-header';
  const hLeft = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.textContent = 'Independent Verification & Review';
  const sub = document.createElement('p');
  sub.textContent = 'Integrity status and masking-review status are strictly separate. Integrity PASS does not imply safe disclosure.';
  hLeft.append(h1, sub);
  header.append(hLeft);

  const actRow = document.createElement('div');
  actRow.style.display = 'flex';
  actRow.style.gap = '8px';
  if (state.running) {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-danger';
    cancelBtn.id = 'cancel-run-btn';
    cancelBtn.textContent = 'Cancel Run';
    cancelBtn.addEventListener('click', handlers.onCancel);
    actRow.append(cancelBtn);
  }
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'btn btn-primary';
  runBtn.id = 'run-verify-btn';
  runBtn.disabled = state.running || state.tables.length === 0;
  runBtn.append(icons.shield(), document.createTextNode(state.running ? 'Verifying…' : state.report ? 'Re-verify & Apply' : 'Run Verification'));
  runBtn.addEventListener('click', handlers.onRun);
  actRow.append(runBtn);
  header.append(actRow);
  frag.append(header);

  // Loading / progress state
  if (state.running) {
    const progSec = document.createElement('section');
    progSec.className = 'section';
    progSec.setAttribute('role', 'status');
    progSec.setAttribute('aria-live', 'polite');
    const st = document.createElement('div');
    st.style.fontWeight = '600';
    st.textContent = state.progressDetail || 'Running masking and independent verification inside Web Worker…';
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.width = `${Math.max(8, state.progressPercent)}%`;
    track.append(fill);
    const meta = document.createElement('div');
    meta.className = 'section-sub mono';
    meta.textContent = `Run #${state.activeRunId} · stage: ${state.progressStage || 'initializing'}`;
    progSec.append(st, track, meta);
    frag.append(progSec);
  }

  // Error banner
  if (state.errorMessage) {
    const err = document.createElement('div');
    err.className = 'banner banner-fail';
    err.id = 'verify-error';
    err.setAttribute('role', 'alert');
    err.append(icons.alert(), document.createTextNode(state.errorMessage));
    frag.append(err);
  }

  // Empty state before first run
  if (!state.report && !state.running) {
    const empty = document.createElement('section');
    empty.className = 'section';
    const box = document.createElement('div');
    box.className = 'empty-state';
    box.textContent =
      state.tables.length === 0
        ? 'Import CSV tables first to run verification.'
        : 'Click "Run Verification" to pseudonymize with an ephemeral session key, independently re-parse the outputs, and inspect integrity and masking-review results.';
    empty.append(box);
    frag.append(empty);
    return frag;
  }

  const report = state.report;
  if (!report) return frag;

  // Separate Integrity & Masking Review Status Panels
  const split = document.createElement('div');
  split.className = 'split-2';

  // Panel A: Integrity Status
  const intPanel = document.createElement('section');
  intPanel.className = 'section';
  const ih = document.createElement('div');
  ih.className = 'section-header';
  const it = document.createElement('h2');
  it.textContent = 'Integrity Status';
  const ib = document.createElement('span');
  ib.id = 'integrity-badge';
  ib.className = report.integrity.status === 'PASS' ? 'badge badge-pass' : 'badge badge-fail';
  ib.textContent = report.integrity.status;
  ih.append(it, ib);
  intPanel.append(ih);

  const iNote = document.createElement('p');
  iNote.className = 'section-sub';
  iNote.style.margin = '0 0 12px';
  iNote.textContent = 'Checks structural & relational preservation only — never equates to safe disclosure or anonymity.';
  intPanel.append(iNote);

  const chkUl = document.createElement('ul');
  chkUl.className = 'check-list';
  for (const name of report.integrity.checksPassed) {
    const li = document.createElement('li');
    li.className = 'ok';
    li.append(icons.check(), document.createTextNode(name.replaceAll('_', ' ')));
    chkUl.append(li);
  }
  for (const f of report.integrity.failures) {
    const li = document.createElement('li');
    li.className = 'err';
    li.append(icons.alert(), document.createTextNode(f));
    chkUl.append(li);
  }
  intPanel.append(chkUl);

  // Panel B: Masking Review Status
  const revPanel = document.createElement('section');
  revPanel.className = 'section';
  const rh = document.createElement('div');
  rh.className = 'section-header';
  const rt = document.createElement('h2');
  rt.textContent = 'Masking Review Status';
  const rb = document.createElement('span');
  rb.id = 'review-badge';
  rb.className =
    report.maskingReview.status === 'CLEAR'
      ? 'badge badge-pass'
      : report.maskingReview.status === 'BLOCKED'
        ? 'badge badge-fail'
        : 'badge badge-warn';
  rb.textContent = report.maskingReview.status;
  rh.append(rt, rb);
  revPanel.append(rh);

  const rNote = document.createElement('p');
  rNote.className = 'section-sub';
  rNote.style.margin = '0 0 10px';
  rNote.textContent = report.maskingReview.blockedByConfirmedResiduals
    ? 'Hard-blocked: confirmed source identifiers remain in exported content.'
    : report.maskingReview.requiresAcknowledgment
      ? `Blocked pending ${report.maskingReview.pendingAcknowledgments.length} explicit acknowledgment(s).`
      : 'All required review scopes satisfied for this run.';
  revPanel.append(rNote);

  const reasons = [...report.maskingReview.reasons, ...report.maskingReview.warnings];
  if (reasons.length > 0) {
    const ul = document.createElement('ul');
    ul.style.margin = '0';
    ul.style.paddingLeft = '18px';
    ul.style.fontSize = '12.5px';
    ul.style.color = 'var(--text-muted)';
    for (const msg of reasons.slice(0, 8)) {
      const li = document.createElement('li');
      li.style.marginBottom = '4px';
      li.textContent = msg;
      ul.append(li);
    }
    revPanel.append(ul);
  }

  split.append(intPanel, revPanel);
  frag.append(split);

  // Metrics Overview
  const metSec = document.createElement('section');
  metSec.className = 'section';
  const mGrid = document.createElement('div');
  mGrid.className = 'metrics-row';
  const addMetric = (label: string, val: string): void => {
    const box = document.createElement('div');
    box.className = 'metric';
    const l = document.createElement('div');
    l.className = 'metric-label';
    l.textContent = label;
    const v = document.createElement('div');
    v.className = 'metric-val';
    v.textContent = val;
    box.append(l, v);
    mGrid.append(box);
  };
  addMetric('Rows Preserved', `${report.totalSourceRows.toLocaleString()} → ${report.totalMaskedRows.toLocaleString()}`);
  addMetric('Total Time', `${report.timingMs.total.toFixed(0)} ms`);
  addMetric('Digest Strength', `${report.crypto.effectiveBits}-bit`);
  addMetric('Confirmed Residuals', String(report.residuals.confirmed.total));
  addMetric('Ambiguous Hits', String(report.residuals.heuristicAmbiguous.total));
  addMetric('Collisions Resolved', String(report.collisions.totalCollisionsResolved));
  metSec.append(mGrid);
  frag.append(metSec);

  // Relational Preservation & Pre-existing Issues
  if (report.relationships.length > 0) {
    const relSec = document.createElement('section');
    relSec.className = 'section';
    const relTitle = document.createElement('h2');
    relTitle.style.margin = '0 0 12px';
    relTitle.style.fontSize = '14.5px';
    relTitle.textContent = 'Relational Preservation';
    relSec.append(relTitle);

    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'data-table';
    tbl.innerHTML = '<thead><tr><th>Link</th><th>Matched (src→msk)</th><th>Orphans</th><th>Null FKs</th><th>New Broken</th><th>Falsely Merged</th><th>Target Dup PKs</th></tr></thead>';
    const tbody = document.createElement('tbody');
    for (const r of report.relationships) {
      const tr = document.createElement('tr');
      const cells = [
        `${r.relationshipLabel} (${r.fromTableLabel}.${r.fromColumnLabel}→${r.toTableLabel}.${r.toColumnLabel})`,
        `${r.matchedReferencesSource.toLocaleString()} → ${r.matchedReferencesMasked.toLocaleString()}`,
        String(r.preExistingUnmatchedSource),
        String(r.nullOrEmptyFksSource),
        String(r.newBrokenRelationships),
        String(r.falselyMergedOrphans),
        String(r.targetDuplicatePrimaryKeyGroups),
      ];
      cells.forEach((txt, i) => {
        const td = document.createElement('td');
        td.className = 'mono';
        if (i === 4 && r.newBrokenRelationships > 0) td.style.color = 'var(--fail)';
        if (i === 5 && r.falselyMergedOrphans > 0) td.style.color = 'var(--fail)';
        if (i === 6 && r.targetDuplicatePrimaryKeyGroups > 0) td.style.color = 'var(--warn)';
        td.textContent = txt;
        tr.append(td);
      });
      tbody.append(tr);
    }
    tbl.append(tbody);
    wrap.append(tbl);
    relSec.append(wrap);
    frag.append(relSec);
  }

  // Residual Findings (Confirmed vs Heuristic/Ambiguous)
  const resSec = document.createElement('section');
  resSec.className = 'section';
  const resTitle = document.createElement('h2');
  resTitle.style.margin = '0 0 10px';
  resTitle.style.fontSize = '14.5px';
  resTitle.textContent = 'Residual Source Identifier Findings';
  resSec.append(resTitle);

  if (report.residuals.confirmed.total > 0) {
    const b = document.createElement('div');
    b.className = 'banner banner-fail';
    b.append(
      icons.alert(),
      document.createTextNode(
        `${report.residuals.confirmed.total} confirmed residual source identifier(s) found (exact ID=${report.residuals.confirmed.exactInIdColumns}, exact other=${report.residuals.confirmed.exactInOtherColumns}, concatenated=${report.residuals.confirmed.concatenatedInOtherColumns}). Return to Masking to drop or redact the affected column(s); acknowledgments cannot override confirmed leaks.`
      )
    );
    resSec.append(b);
  }

  if (report.residuals.samples.length === 0) {
    const ok = document.createElement('div');
    ok.className = 'section-sub';
    ok.textContent = `Scanned ${report.residuals.scannedCells.toLocaleString()} output cells — zero residual identifier matches detected.`;
    resSec.append(ok);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'data-table';
    tbl.innerHTML = '<thead><tr><th>Location</th><th>Domain</th><th>Confidence</th><th>Type</th><th>Row</th><th>Len (hit/cell)</th></tr></thead>';
    const tbody = document.createElement('tbody');
    for (const s of report.residuals.samples.slice(0, 12)) {
      const tr = document.createElement('tr');
      const tdLoc = document.createElement('td');
      tdLoc.className = 'mono';
      tdLoc.textContent = `${s.tableLabel}.${s.columnLabel}`;
      const tdDom = document.createElement('td');
      tdDom.className = 'mono';
      tdDom.textContent = s.domainLabel;
      const tdConf = document.createElement('td');
      const cb = document.createElement('span');
      cb.className = s.confidence === 'confirmed' ? 'badge badge-fail' : 'badge badge-warn';
      cb.textContent = s.confidence === 'confirmed' ? 'Confirmed' : 'Ambiguous';
      tdConf.append(cb);
      const tdType = document.createElement('td');
      tdType.className = 'mono';
      tdType.textContent = s.matchType;
      const tdRow = document.createElement('td');
      tdRow.className = 'mono';
      tdRow.textContent = String(s.rowIndex);
      const tdLen = document.createElement('td');
      tdLen.className = 'mono';
      tdLen.textContent = `${s.matchedTokenLength} / ${s.cellLength}`;
      tr.append(tdLoc, tdDom, tdConf, tdType, tdRow, tdLen);
      tbody.append(tr);
    }
    tbl.append(tbody);
    wrap.append(tbl);
    resSec.append(wrap);
  }
  frag.append(resSec);

  // Separate Fingerprint-Bound Acknowledgments
  const requiredScopes = (['duplicatePrimaryKeys', 'unreviewedRetainedFreeText', 'ambiguousResiduals'] as const).filter(
    (k) => report.maskingReview.required[k]
  );

  if (requiredScopes.length > 0 && !report.maskingReview.blockedByConfirmedResiduals) {
    const ackSec = document.createElement('section');
    ackSec.className = 'section';
    const ah = document.createElement('div');
    ah.className = 'section-header';
    const at = document.createElement('h2');
    at.textContent = 'Required Acknowledgments (bound to this exact run)';
    const ab = document.createElement('span');
    ab.className = report.maskingReview.requiresAcknowledgment ? 'badge badge-warn' : 'badge badge-pass';
    ab.textContent = report.maskingReview.requiresAcknowledgment ? 'Pending' : 'Fulfilled';
    ah.append(at, ab);
    ackSec.append(ah);

    const stack = document.createElement('div');
    stack.className = 'ack-stack';
    const checkedMap = {
      duplicatePrimaryKeys: state.ackDuplicatePrimaryKeys,
      unreviewedRetainedFreeText: state.ackUnreviewedRetainedFreeText,
      ambiguousResiduals: state.ackAmbiguousResiduals,
    };

    for (const scope of requiredScopes) {
      const meta = ACK_LABELS[scope];
      const lbl = document.createElement('label');
      lbl.className = `checkbox-row${checkedMap[scope] ? ' checked' : ''}`;
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.id = meta.id;
      chk.checked = checkedMap[scope];
      chk.addEventListener('change', () => handlers.onToggleAck(scope, chk.checked));
      const textWrap = document.createElement('span');
      const strong = document.createElement('strong');
      strong.textContent = meta.title;
      const desc = document.createElement('span');
      desc.className = 'checkbox-meta';
      desc.textContent = meta.desc;
      textWrap.append(strong, desc);
      lbl.append(chk, textWrap);
      stack.append(lbl);
    }
    ackSec.append(stack);

    const note = document.createElement('div');
    note.className = 'section-sub';
    note.style.marginTop = '10px';
    note.textContent =
      'Changing any file, relationship, or column rule automatically clears approvals. Click "Re-verify & Apply" to re-run and bind approvals locally.';
    ackSec.append(note);
    frag.append(ackSec);
  }

  const footer = document.createElement('div');
  footer.className = 'footer-nav';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'btn';
  backBtn.textContent = '← Back to Masking';
  backBtn.addEventListener('click', handlers.onBack);
  const expBtn = document.createElement('button');
  expBtn.type = 'button';
  expBtn.className = isExportStrictlyAllowed(state) ? 'btn btn-primary' : 'btn';
  expBtn.id = 'next-to-export';
  expBtn.textContent = isExportStrictlyAllowed(state) ? 'Continue to Export →' : 'View Export Status →';
  expBtn.addEventListener('click', handlers.onGoExport);
  footer.append(backBtn, expBtn);
  frag.append(footer);

  return frag;
}
