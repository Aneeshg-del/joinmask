import { applyFormulaGuard } from '../../csv/serializer';
import {
  createTableScopedDomain,
  formatDomainDisplay,
  getLockedDomainForColumn,
  sanitizeCustomDomainName,
  suggestPrefix,
} from '../../engine/relationships';
import type { ColumnAction, FormulaGuardMode } from '../../types';
import { icons } from '../icons';
import { parseNullTokens, type StudioState } from '../state';

export interface MaskingViewHandlers {
  onSelectTable: (tableName: string) => void;
  onUpdateColumnAction: (tableName: string, colName: string, action: ColumnAction) => void;
  onChangeDigestBits: (hexLen: number) => void;
  onChangeFormulaGuard: (mode: FormulaGuardMode) => void;
  onChangeNullTokens: (extraTokens: string) => void;
  onToggleShowRawPreview: (show: boolean) => void;
  onBack: () => void;
  onRunVerify: () => void;
}

export function renderMaskingView(state: StudioState, handlers: MaskingViewHandlers): HTMLElement {
  const frag = document.createElement('div');
  frag.className = 'view-enter';

  const header = document.createElement('div');
  header.className = 'view-header';
  const hLeft = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.textContent = 'Masking Rules & Preview';
  const sub = document.createElement('p');
  sub.textContent = 'Every column requires an explicit action. Linked PK/FK columns enforce identical mapping domains.';
  hLeft.append(h1, sub);
  header.append(hLeft);
  frag.append(header);

  if (state.tables.length === 0) {
    const empty = document.createElement('section');
    empty.className = 'section';
    empty.innerHTML = '<div class="empty-state">Import CSV tables before configuring masking rules.</div>';
    frag.append(empty);
    return frag;
  }

  // Global Security Controls
  const secBar = document.createElement('section');
  secBar.className = 'section';
  const secForm = document.createElement('div');
  secForm.className = 'inline-form';

  const hexSel = document.createElement('select');
  hexSel.id = 'digest-hex-length';
  for (const [val, label] of [
    ['32', '128-bit (32 hex, default)'],
    ['24', '96-bit (24 hex)'],
    ['16', '64-bit (16 hex)'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val!;
    opt.textContent = label!;
    hexSel.append(opt);
  }
  hexSel.value = String(state.digestHexLength);
  hexSel.addEventListener('change', () => handlers.onChangeDigestBits(Number(hexSel.value)));

  const guardSel = document.createElement('select');
  guardSel.id = 'formula-guard';
  for (const [val, label] of [
    ['prefix_apostrophe', 'Prefix apostrophe (default)'],
    ['redact', 'Redact formula cells'],
    ['flag_only', 'Flag only (unneutralized)'],
    ['off', 'Off'],
  ]) {
    const opt = document.createElement('option');
    opt.value = val!;
    opt.textContent = label!;
    guardSel.append(opt);
  }
  guardSel.value = state.formulaGuard;
  guardSel.addEventListener('change', () => handlers.onChangeFormulaGuard(guardSel.value as FormulaGuardMode));

  const nullInput = document.createElement('input');
  nullInput.type = 'text';
  nullInput.id = 'null-tokens';
  nullInput.placeholder = 'e.g. NULL, N/A';
  nullInput.style.width = '180px';
  nullInput.value = state.extraNullTokensInput;
  nullInput.addEventListener('change', () => handlers.onChangeNullTokens(nullInput.value));

  const mkField = (label: string, control: HTMLElement): HTMLElement => {
    const l = document.createElement('label');
    l.className = 'field';
    l.textContent = label;
    l.append(control);
    return l;
  };

  secForm.append(
    mkField('HMAC-SHA256 Strength', hexSel),
    mkField('Formula Injection Guard', guardSel),
    mkField('Extra Null Markers (empty always null)', nullInput)
  );
  secBar.append(secForm);
  frag.append(secBar);

  // Table selector tabs
  const activeName =
    state.activeMaskTable && state.tables.some((t) => t.tableName === state.activeMaskTable)
      ? state.activeMaskTable
      : state.tables[0]!.tableName;
  const activeTable = state.tables.find((t) => t.tableName === activeName)!;
  const colActions = state.columns[activeName] ?? {};
  const pkCol = state.primaryKeys[activeName] ?? '';

  const rulesSec = document.createElement('section');
  rulesSec.className = 'section';

  const tabBar = document.createElement('div');
  tabBar.className = 'tab-bar';
  tabBar.setAttribute('role', 'tablist');
  tabBar.setAttribute('aria-label', 'Tables');
  for (const t of state.tables) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab-btn';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(t.tableName === activeName));
    btn.textContent = `${t.tableName} (${t.parsed.headers.length})`;
    btn.addEventListener('click', () => handlers.onSelectTable(t.tableName));
    tabBar.append(btn);
  }
  rulesSec.append(tabBar);

  // Column rules table
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const tbl = document.createElement('table');
  tbl.className = 'data-table';
  tbl.innerHTML = '<thead><tr><th>Column</th><th>Action</th><th>Configuration</th><th>Link / Review</th></tr></thead>';
  const tbody = document.createElement('tbody');

  for (const colName of activeTable.parsed.headers) {
    const action: ColumnAction = colActions[colName] ?? { kind: 'retain', freeText: true, reviewed: false };
    const isPk = colName === pkCol;
    const locked = getLockedDomainForColumn(activeName, colName, state.relationships);
    const tr = document.createElement('tr');

    const tdCol = document.createElement('td');
    tdCol.className = 'mono';
    tdCol.textContent = colName;
    if (isPk) {
      const pkBadge = document.createElement('span');
      pkBadge.className = 'badge badge-pass';
      pkBadge.style.marginLeft = '8px';
      pkBadge.textContent = 'PK';
      tdCol.append(pkBadge);
    }

    const tdAct = document.createElement('td');
    const actSel = document.createElement('select');
    actSel.setAttribute('aria-label', `Action for ${activeName}.${colName}`);
    for (const [k, label] of [
      ['retain', 'Retain'],
      ['drop', 'Drop'],
      ['redact', 'Redact'],
      ['pseudonymize', 'Pseudonymize'],
    ]) {
      const o = document.createElement('option');
      o.value = k!;
      o.textContent = label!;
      actSel.append(o);
    }
    actSel.value = action.kind;
    if (isPk || locked) {
      actSel.disabled = true;
    }
    actSel.addEventListener('change', () => {
      const nextKind = actSel.value as ColumnAction['kind'];
      if (nextKind === 'drop') {
        handlers.onUpdateColumnAction(activeName, colName, { kind: 'drop' });
      } else if (nextKind === 'redact') {
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'redact',
          replacement: `[REDACTED_${colName.toUpperCase().replace(/[^A-Z0-9]/g, '_').slice(0, 18)}]`,
        });
      } else if (nextKind === 'pseudonymize') {
        // Isolated collision-safe default domain scoped to (table, column)
        const dom = createTableScopedDomain(activeName, colName);
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'pseudonymize',
          domain: dom,
          prefix: suggestPrefix(colName, activeName),
        });
      } else {
        // Switching to Retain ALWAYS requires explicit review regardless of freeText
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'retain',
          freeText: /(note|body|subject|message|comment|desc|text|memo|address)/i.test(colName),
          reviewed: false,
        });
      }
    });
    tdAct.append(actSel);

    const tdCfg = document.createElement('td');
    if (action.kind === 'pseudonymize') {
      const domInput = document.createElement('input');
      domInput.type = 'text';
      domInput.id = `dom-${activeName}-${colName}`;
      domInput.value = formatDomainDisplay(action.domain);
      domInput.disabled = Boolean(locked);
      domInput.style.width = '180px';
      domInput.title = 'Leave as table.column for isolated pseudonyms, or enter a shared custom domain name.';
      domInput.setAttribute('aria-label', `Domain for ${activeName}.${colName}`);
      domInput.addEventListener('change', () => {
        const raw = domInput.value.trim();
        const dom = !raw || raw === `${activeName}.${colName}`
          ? createTableScopedDomain(activeName, colName)
          : sanitizeCustomDomainName(raw);
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'pseudonymize',
          domain: dom,
          prefix: suggestPrefix(dom),
        });
      });
      tdCfg.append(domInput);
    } else if (action.kind === 'redact') {
      const repInput = document.createElement('input');
      repInput.type = 'text';
      repInput.value = action.replacement ?? '[REDACTED]';
      repInput.style.width = '180px';
      repInput.setAttribute('aria-label', `Redaction replacement for ${activeName}.${colName}`);
      repInput.addEventListener('change', () => {
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'redact',
          replacement: repInput.value || '[REDACTED]',
        });
      });
      tdCfg.append(repInput);
    } else if (action.kind === 'retain') {
      const opts = document.createElement('div');
      opts.style.display = 'flex';
      opts.style.gap = '12px';
      opts.style.fontSize = '12px';

      const ftLabel = document.createElement('label');
      ftLabel.style.display = 'inline-flex';
      ftLabel.style.alignItems = 'center';
      ftLabel.style.gap = '5px';
      const ftChk = document.createElement('input');
      ftChk.type = 'checkbox';
      ftChk.checked = Boolean(action.freeText);
      ftChk.style.accentColor = 'var(--accent)';
      ftChk.addEventListener('change', () => {
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'retain',
          freeText: ftChk.checked,
          reviewed: action.reviewed === true,
        });
      });
      ftLabel.append(ftChk, 'Free text');

      const revLabel = document.createElement('label');
      revLabel.style.display = 'inline-flex';
      revLabel.style.alignItems = 'center';
      revLabel.style.gap = '5px';
      const revChk = document.createElement('input');
      revChk.type = 'checkbox';
      revChk.checked = action.reviewed === true;
      revChk.style.accentColor = 'var(--accent)';
      revChk.addEventListener('change', () => {
        handlers.onUpdateColumnAction(activeName, colName, {
          kind: 'retain',
          freeText: Boolean(action.freeText),
          reviewed: revChk.checked,
        });
      });
      revLabel.append(revChk, 'Reviewed');
      opts.append(ftLabel, revLabel);
      tdCfg.append(opts);
    } else {
      tdCfg.className = 'section-sub';
      tdCfg.textContent = 'Removed from exported CSV';
    }

    const tdMeta = document.createElement('td');
    if (locked) {
      const lb = document.createElement('span');
      lb.className = 'badge badge-pass';
      lb.append(icons.lock(), document.createTextNode(`Locked: ${locked.linkedTo}`));
      tdMeta.append(lb);
    } else if (action.kind === 'retain' && action.reviewed !== true) {
      const wb = document.createElement('span');
      wb.className = 'badge badge-warn';
      wb.textContent = 'Needs review';
      tdMeta.append(wb);
    } else if (action.kind === 'drop') {
      const db = document.createElement('span');
      db.className = 'badge badge-neutral';
      db.textContent = 'Dropped';
      tdMeta.append(db);
    } else {
      const ok = document.createElement('span');
      ok.className = 'badge badge-neutral';
      ok.textContent = 'Explicit';
      tdMeta.append(ok);
    }

    tr.append(tdCol, tdAct, tdCfg, tdMeta);
    tbody.append(tr);
  }
  tbl.append(tbody);
  wrap.append(tbl);
  rulesSec.append(wrap);
  frag.append(rulesSec);

  // Bounded Before / After Preview (first 8 rows)
  const prevSec = document.createElement('section');
  prevSec.className = 'section';
  const prevHdr = document.createElement('div');
  prevHdr.className = 'preview-controls';
  const pt = document.createElement('h2');
  pt.style.margin = '0';
  pt.style.fontSize = '14.5px';
  pt.textContent = `Bounded Preview — ${activeName} (first ${Math.min(8, activeTable.parsed.rows.length)} rows)`;
  const pNote = document.createElement('span');
  pNote.className = 'section-sub';
  pNote.style.display = 'inline-flex';
  pNote.style.alignItems = 'center';
  pNote.style.gap = '10px';
  const rawToggleLbl = document.createElement('label');
  rawToggleLbl.style.display = 'inline-flex';
  rawToggleLbl.style.alignItems = 'center';
  rawToggleLbl.style.gap = '5px';
  rawToggleLbl.style.cursor = 'pointer';
  const rawChk = document.createElement('input');
  rawChk.type = 'checkbox';
  rawChk.id = 'toggle-raw-preview';
  rawChk.checked = state.showRawPreview;
  rawChk.style.accentColor = 'var(--accent)';
  rawChk.addEventListener('change', () => handlers.onToggleShowRawPreview(rawChk.checked));
  rawToggleLbl.append(rawChk, 'Show raw dropped/source tooltips');
  pNote.append(document.createTextNode('Illustrative preview only · '), rawToggleLbl);
  prevHdr.append(pt, pNote);
  prevSec.append(prevHdr);

  const nullSet = new Set(parseNullTokens(state.extraNullTokensInput));
  const pWrap = document.createElement('div');
  pWrap.className = 'table-wrap';
  const pTbl = document.createElement('table');
  pTbl.className = 'data-table';
  const pHead = document.createElement('thead');
  const pHeadRow = document.createElement('tr');
  for (const h of activeTable.parsed.headers) {
    const th = document.createElement('th');
    th.textContent = h;
    pHeadRow.append(th);
  }
  pHead.append(pHeadRow);
  pTbl.append(pHead);

  const pBody = document.createElement('tbody');
  const previewRows = activeTable.parsed.rows.slice(0, 8);
  previewRows.forEach((srcRow) => {
    const tr = document.createElement('tr');
    activeTable.parsed.headers.forEach((colName, cIdx) => {
      const td = document.createElement('td');
      td.className = 'mono';
      const rawVal = srcRow[cIdx] ?? '';
      const act = colActions[colName] ?? { kind: 'retain' as const };
      const clip = (s: string): string => (s.length > 26 ? `${s.slice(0, 26)}…` : s);

      if (act.kind === 'drop') {
        td.classList.add('cell-dropped');
        td.textContent = state.showRawPreview ? (clip(rawVal) || '∅') : '[DROPPED]';
      } else if (act.kind === 'redact') {
        td.classList.add('cell-redacted');
        td.textContent = rawVal.length > 0 && !nullSet.has(rawVal) ? (act.replacement ?? '[REDACTED]') : rawVal;
      } else if (act.kind === 'pseudonymize') {
        if (nullSet.has(rawVal)) {
          td.textContent = rawVal === '' ? '""' : rawVal;
        } else {
          td.classList.add('cell-pseudo');
          const prefix = act.prefix ?? suggestPrefix(act.domain);
          const hex = Object.prototype.hasOwnProperty.call(state.previewPseudoMap, `${act.domain}\0${rawVal}`)
            ? state.previewPseudoMap[`${act.domain}\0${rawVal}`]
            : undefined;
          td.textContent = hex ? `${prefix}${clip(hex)}` : `${prefix}<${state.digestHexLength}hex>`;
          td.title = state.showRawPreview
            ? `Before: ${clip(rawVal)} → domain "${formatDomainDisplay(act.domain)}"`
            : `Pseudonymized in domain "${formatDomainDisplay(act.domain)}"`;
        }
      } else {
        const guarded = applyFormulaGuard(rawVal, state.formulaGuard, state.allowSignedNumericLiterals);
        if (guarded.neutralized) {
          td.classList.add('cell-formula');
          td.title = 'Neutralized spreadsheet formula trigger';
        }
        td.textContent = clip(guarded.value);
      }
      tr.append(td);
    });
    pBody.append(tr);
  });
  pTbl.append(pBody);
  pWrap.append(pTbl);
  prevSec.append(pWrap);
  frag.append(prevSec);

  const footer = document.createElement('div');
  footer.className = 'footer-nav';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'btn';
  backBtn.textContent = '← Back to Relationships';
  backBtn.addEventListener('click', handlers.onBack);
  const runBtn = document.createElement('button');
  runBtn.type = 'button';
  runBtn.className = 'btn btn-primary';
  runBtn.id = 'next-to-verify';
  runBtn.append(icons.shield(), document.createTextNode('Run Verification →'));
  runBtn.addEventListener('click', handlers.onRunVerify);
  footer.append(backBtn, runBtn);
  frag.append(footer);

  return frag;
}
