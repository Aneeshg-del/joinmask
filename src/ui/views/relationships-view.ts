import {
  createTableScopedDomain,
  formatDomainDisplay,
  sanitizeCustomDomainName,
  type RelationshipSuggestion,
} from '../../engine/relationships';
import { icons } from '../icons';
import { renderRelationshipMap } from '../relationship-map';
import type { StudioState } from '../state';

export interface RelationshipsViewHandlers {
  onSelectEdge: (edgeId: string) => void;
  onChangePrimaryKey: (tableName: string, pkColumn: string) => void;
  onAcceptSuggestion: (suggestion: RelationshipSuggestion) => void;
  onDismissSuggestion: (suggestionId: string) => void;
  onAddManual: (fromTable: string, fromColumn: string, toTable: string, toColumn: string, domain: string) => void;
  onToggleConfirm: (relId: string, confirmed: boolean) => void;
  onRemoveRelationship: (relId: string) => void;
  onBack: () => void;
  onNext: () => void;
}

export function renderRelationshipsView(state: StudioState, handlers: RelationshipsViewHandlers): HTMLElement {
  const frag = document.createElement('div');
  frag.className = 'view-enter';

  const header = document.createElement('div');
  header.className = 'view-header';
  const hLeft = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.textContent = 'Table Relationships';
  const sub = document.createElement('p');
  sub.textContent = 'Declare primary keys and confirm foreign-key links. Linked columns share a consistent HMAC domain.';
  hLeft.append(h1, sub);
  header.append(hLeft);
  frag.append(header);

  if (state.relationshipError) {
    const err = document.createElement('div');
    err.className = 'banner banner-fail';
    err.id = 'relationship-error';
    err.setAttribute('role', 'alert');
    err.append(icons.alert(), document.createTextNode(state.relationshipError));
    frag.append(err);
  }

  if (state.tables.length === 0) {
    const empty = document.createElement('section');
    empty.className = 'section';
    empty.innerHTML = '<div class="empty-state">Import at least one CSV table first.</div>';
    frag.append(empty);
    return frag;
  }

  // Visual ER Diagram
  const mapSec = document.createElement('section');
  mapSec.className = 'section';
  const mapHdr = document.createElement('div');
  mapHdr.className = 'section-header';
  const mapTitle = document.createElement('h2');
  mapTitle.textContent = 'Visual Relationship Map';
  const legend = document.createElement('span');
  legend.className = 'section-sub';
  legend.textContent = 'Solid mint = confirmed · Dashed amber = suggested · Dashed gray = unconfirmed';
  mapHdr.append(mapTitle, legend);
  mapSec.append(
    mapHdr,
    renderRelationshipMap(
      state.tables,
      state.primaryKeys,
      state.relationships,
      state.suggestions,
      state.selectedEdgeId,
      handlers.onSelectEdge
    )
  );
  frag.append(mapSec);

  // Primary Key declarations
  const pkSec = document.createElement('section');
  pkSec.className = 'section';
  const pkTitle = document.createElement('h2');
  pkTitle.textContent = 'Primary Keys';
  pkTitle.style.margin = '0 0 12px';
  pkTitle.style.fontSize = '14.5px';
  pkSec.append(pkTitle);

  const pkForm = document.createElement('div');
  pkForm.className = 'inline-form';
  for (const t of state.tables) {
    const field = document.createElement('label');
    field.className = 'field';
    field.textContent = t.tableName;
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', `Primary key for ${t.tableName}`);
    for (const col of t.parsed.headers) {
      const opt = document.createElement('option');
      opt.value = col;
      opt.textContent = col;
      sel.append(opt);
    }
    sel.value = state.primaryKeys[t.tableName] ?? t.parsed.headers[0] ?? '';
    sel.addEventListener('change', () => handlers.onChangePrimaryKey(t.tableName, sel.value));
    field.append(sel);
    pkForm.append(field);
  }
  pkSec.append(pkForm);
  frag.append(pkSec);

  // Candidate Suggestions
  if (state.suggestions.length > 0) {
    const sugSec = document.createElement('section');
    sugSec.className = 'section';
    const sh = document.createElement('div');
    sh.className = 'section-header';
    const st = document.createElement('h2');
    st.textContent = `Suggested Relationships (${state.suggestions.length})`;
    const ss = document.createElement('span');
    ss.className = 'section-sub';
    ss.textContent = 'Inferred from column names and bounded sample overlap. Accept explicitly to enforce.';
    sh.append(st, ss);
    sugSec.append(sh);

    for (const s of state.suggestions) {
      const row = document.createElement('div');
      row.className = 'suggestion-row';
      row.setAttribute('data-suggestion-id', s.id);
      row.setAttribute('data-confidence', s.confidence);
      const info = document.createElement('div');
      const strong = document.createElement('div');
      strong.className = 'mono';
      strong.style.fontWeight = '600';
      strong.textContent = `${s.fromTable}.${s.fromColumn} → ${s.toTable}.${s.toColumn}`;
      const tag = document.createElement('span');
      tag.className = s.matchKind === 'name_and_overlap' ? 'badge badge-pass' : 'badge badge-warn';
      tag.style.marginLeft = '8px';
      tag.textContent = s.matchKind === 'name_and_overlap' ? 'Name + Overlap' : 'Coincidental Overlap';
      strong.append(tag);
      const meta = document.createElement('div');
      meta.className = 'section-sub';
      meta.textContent = `${s.reason} · domain: ${formatDomainDisplay(s.domain)}`;
      info.append(strong, meta);

      const btns = document.createElement('div');
      btns.style.display = 'flex';
      btns.style.gap = '8px';
      const acc = document.createElement('button');
      acc.type = 'button';
      acc.className = 'btn btn-primary btn-sm';
      acc.append(icons.check(), document.createTextNode('Accept & Confirm'));
      acc.addEventListener('click', () => handlers.onAcceptSuggestion(s));
      const dis = document.createElement('button');
      dis.type = 'button';
      dis.className = 'btn btn-ghost btn-sm';
      dis.textContent = 'Dismiss';
      dis.addEventListener('click', () => handlers.onDismissSuggestion(s.id));
      btns.append(acc, dis);
      row.append(info, btns);
      sugSec.append(row);
    }
    frag.append(sugSec);
  }

  // Declared Relationships Table + Manual Add
  const relSec = document.createElement('section');
  relSec.className = 'section';
  const rh = document.createElement('div');
  rh.className = 'section-header';
  const rt = document.createElement('h2');
  rt.textContent = `Declared Relationships (${state.relationships.length})`;
  rh.append(rt);
  relSec.append(rh);

  if (state.relationships.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No relationships declared yet. Accept a suggestion above or add a foreign key below.';
    relSec.append(empty);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const tbl = document.createElement('table');
    tbl.className = 'data-table';
    tbl.innerHTML = '<thead><tr><th>Foreign Key</th><th>Primary Key</th><th>Mapping Domain</th><th>Status</th><th></th></tr></thead>';
    const tbody = document.createElement('tbody');

    for (const r of state.relationships) {
      const tr = document.createElement('tr');
      if (state.selectedEdgeId === r.id) {
        tr.style.background = 'var(--accent-muted)';
      }

      const tdFrom = document.createElement('td');
      tdFrom.className = 'mono';
      tdFrom.textContent = `${r.fromTable}.${r.fromColumn}`;

      const tdTo = document.createElement('td');
      tdTo.className = 'mono';
      tdTo.textContent = `${r.toTable}.${r.toColumn}`;

      const tdDom = document.createElement('td');
      tdDom.className = 'mono';
      tdDom.style.color = 'var(--accent)';
      tdDom.textContent = formatDomainDisplay(r.domain);

      const tdStat = document.createElement('td');
      const chkLabel = document.createElement('label');
      chkLabel.style.display = 'inline-flex';
      chkLabel.style.alignItems = 'center';
      chkLabel.style.gap = '6px';
      chkLabel.style.cursor = 'pointer';
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = r.confirmed;
      chk.style.accentColor = 'var(--accent)';
      chk.addEventListener('change', () => handlers.onToggleConfirm(r.id, chk.checked));
      const badge = document.createElement('span');
      badge.className = r.confirmed ? 'badge badge-pass' : 'badge badge-warn';
      badge.textContent = r.confirmed ? 'Confirmed' : 'Unconfirmed';
      chkLabel.append(chk, badge);
      tdStat.append(chkLabel);

      const tdRm = document.createElement('td');
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost btn-sm';
      rmBtn.setAttribute('aria-label', `Remove relationship ${r.fromTable}.${r.fromColumn} to ${r.toTable}.${r.toColumn}`);
      rmBtn.append(icons.x());
      rmBtn.addEventListener('click', () => handlers.onRemoveRelationship(r.id));
      tdRm.append(rmBtn);

      tr.append(tdFrom, tdTo, tdDom, tdStat, tdRm);
      tbody.append(tr);
    }
    tbl.append(tbody);
    wrap.append(tbl);
    relSec.append(wrap);
  }

  // Manual Relationship Add Form (only when >= 2 tables exist)
  if (state.tables.length >= 2) {
    const addWrap = document.createElement('div');
    addWrap.style.marginTop = '16px';
    addWrap.style.paddingTop = '14px';
    addWrap.style.borderTop = '1px solid var(--border-subtle)';

    const form = document.createElement('div');
    form.className = 'inline-form';

    const fromTblSel = document.createElement('select');
    const fromColSel = document.createElement('select');
    const toTblSel = document.createElement('select');
    const toColSel = document.createElement('select');
    const domainInput = document.createElement('input');
    domainInput.type = 'text';
    domainInput.placeholder = 'domain_name';
    domainInput.style.width = '140px';

    const fillCols = (sel: HTMLSelectElement, tableName: string): void => {
      sel.replaceChildren();
      const t = state.tables.find((x) => x.tableName === tableName);
      for (const h of t?.parsed.headers ?? []) {
        const o = document.createElement('option');
        o.value = h;
        o.textContent = h;
        sel.append(o);
      }
    };

    for (const t of state.tables) {
      const o1 = document.createElement('option');
      o1.value = t.tableName;
      o1.textContent = t.tableName;
      fromTblSel.append(o1);
      const o2 = document.createElement('option');
      o2.value = t.tableName;
      o2.textContent = t.tableName;
      toTblSel.append(o2);
    }
    fromTblSel.value = state.tables[1]!.tableName;
    toTblSel.value = state.tables[0]!.tableName;
    fillCols(fromColSel, fromTblSel.value);
    fillCols(toColSel, toTblSel.value);
    domainInput.value = `${toTblSel.value}.${toColSel.value}`;

    fromTblSel.addEventListener('change', () => fillCols(fromColSel, fromTblSel.value));
    toTblSel.addEventListener('change', () => {
      fillCols(toColSel, toTblSel.value);
      const pk = state.primaryKeys[toTblSel.value];
      if (pk) toColSel.value = pk;
      domainInput.value = `${toTblSel.value}.${toColSel.value}`;
    });
    toColSel.addEventListener('change', () => {
      domainInput.value = `${toTblSel.value}.${toColSel.value}`;
    });

    const mkField = (label: string, control: HTMLElement): HTMLElement => {
      const l = document.createElement('label');
      l.className = 'field';
      l.textContent = label;
      l.append(control);
      return l;
    };

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'btn';
    addBtn.id = 'add-manual-rel-btn';
    addBtn.append(icons.plus(), document.createTextNode('Add Link'));
    addBtn.addEventListener('click', () => {
      if (fromTblSel.value === toTblSel.value) return;
      const rawDom = domainInput.value.trim();
      const resolvedDom = !rawDom || rawDom === `${toTblSel.value}.${toColSel.value}`
        ? createTableScopedDomain(toTblSel.value, toColSel.value)
        : sanitizeCustomDomainName(rawDom);
      handlers.onAddManual(
        fromTblSel.value,
        fromColSel.value,
        toTblSel.value,
        toColSel.value,
        resolvedDom
      );
    });

    form.append(
      mkField('From Table', fromTblSel),
      mkField('FK Column', fromColSel),
      mkField('To Table', toTblSel),
      mkField('PK Column', toColSel),
      mkField('Domain', domainInput),
      addBtn
    );
    addWrap.append(form);
    relSec.append(addWrap);
  }

  frag.append(relSec);

  const footer = document.createElement('div');
  footer.className = 'footer-nav';
  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'btn';
  backBtn.textContent = '← Back to Import';
  backBtn.addEventListener('click', handlers.onBack);
  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'btn btn-primary';
  nextBtn.id = 'next-to-masking';
  nextBtn.textContent = 'Continue to Masking Rules →';
  nextBtn.addEventListener('click', handlers.onNext);
  footer.append(backBtn, nextBtn);
  frag.append(footer);

  return frag;
}
