import { DEFAULT_PARSER_LIMITS } from '../../csv/parser';
import { icons } from '../icons';
import type { StudioState } from '../state';

export interface ImportViewHandlers {
  onImportFiles: (files: File[]) => void;
  onLoadSample: () => void;
  onRemoveTable: (tableName: string) => void;
  onRenameTable: (oldName: string, newName: string) => void;
  onResetSession: () => void;
  onNext: () => void;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function renderImportView(state: StudioState, handlers: ImportViewHandlers): HTMLElement {
  const frag = document.createElement('div');
  frag.className = 'view-enter';

  // Header
  const header = document.createElement('div');
  header.className = 'view-header';
  const hLeft = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.textContent = 'Import CSV Tables';
  const sub = document.createElement('p');
  sub.textContent = 'Files stay in local browser memory only. Zero uploads, zero external requests.';
  hLeft.append(h1, sub);
  header.append(hLeft);

  if (state.tables.length > 0) {
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn btn-danger btn-sm';
    resetBtn.append(icons.trash(), document.createTextNode('Reset Session'));
    resetBtn.addEventListener('click', handlers.onResetSession);
    header.append(resetBtn);
  }
  frag.append(header);

  // Import validation error banner
  if (state.importError) {
    const banner = document.createElement('div');
    banner.className = 'banner banner-fail';
    banner.id = 'import-error';
    banner.setAttribute('role', 'alert');
    banner.append(icons.alert(), document.createTextNode(state.importError));
    frag.append(banner);
  }

  // Dropzone section
  const dropSection = document.createElement('section');
  dropSection.className = 'section';

  const dropzone = document.createElement('div');
  dropzone.className = 'dropzone';
  dropzone.id = 'csv-dropzone';
  dropzone.tabIndex = 0;
  dropzone.setAttribute('role', 'region');
  dropzone.setAttribute('aria-label', 'CSV file drop zone');

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.id = 'csv-file-input';
  fileInput.accept = '.csv,text/csv';
  fileInput.multiple = true;
  fileInput.className = 'sr-only';
  fileInput.addEventListener('change', () => {
    const list = Array.from(fileInput.files ?? []);
    if (list.length > 0) handlers.onImportFiles(list);
    fileInput.value = '';
  });

  const upIcon = icons.upload();
  upIcon.setAttribute('width', '28');
  upIcon.setAttribute('height', '28');
  upIcon.style.color = 'var(--accent)';

  const dTitle = document.createElement('div');
  dTitle.className = 'dropzone-title';
  dTitle.textContent = 'Drop related UTF-8 CSV files here';

  const dSub = document.createElement('p');
  dSub.className = 'dropzone-sub';
  dSub.textContent = `Multiple .csv files · max ${fmtBytes(DEFAULT_PARSER_LIMITS.maxFileSizeBytes)}/file · ${DEFAULT_PARSER_LIMITS.maxRowsPerTable.toLocaleString()} rows/table · ${DEFAULT_PARSER_LIMITS.maxTotalRows.toLocaleString()} rows total`;

  const sampleHint = document.createElement('p');
  sampleHint.className = 'section-sub';
  sampleHint.style.margin = '12px 0 0';
  sampleHint.textContent = 'Synthetic sample loads 3 related tables (customers, orders, support_tickets) to demonstrate PK/FK linking, consistent pseudonymization, independent verification, and export gating.';

  const actions = document.createElement('div');
  actions.className = 'dropzone-actions';

  const chooseBtn = document.createElement('button');
  chooseBtn.type = 'button';
  chooseBtn.className = 'btn btn-primary';
  chooseBtn.id = 'choose-files-btn';
  chooseBtn.append(icons.upload(), document.createTextNode('Select CSV Files'));
  chooseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });

  const sampleBtn = document.createElement('button');
  sampleBtn.type = 'button';
  sampleBtn.className = 'btn';
  sampleBtn.id = 'load-sample-btn';
  sampleBtn.textContent = 'Try Synthetic Sample (1-click demo)';
  sampleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    handlers.onLoadSample();
  });

  actions.append(chooseBtn, sampleBtn);
  dropzone.append(upIcon, dTitle, dSub, actions, sampleHint, fileInput);

  dropzone.addEventListener('click', () => fileInput.click());
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('drag-active');
  });
  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('drag-active');
  });
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('drag-active');
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length > 0) handlers.onImportFiles(files);
  });

  dropSection.append(dropzone);
  frag.append(dropSection);

  // Loaded tables summary
  if (state.tables.length > 0) {
    const totalRows = state.tables.reduce((acc, t) => acc + t.parsed.rows.length, 0);
    const totalBytes = state.tables.reduce((acc, t) => acc + t.bytes.byteLength, 0);

    const summary = document.createElement('section');
    summary.className = 'section';
    const sh = document.createElement('div');
    sh.className = 'section-header';
    const shTitle = document.createElement('h2');
    shTitle.textContent = `Loaded Tables (${state.tables.length})`;
    const shMeta = document.createElement('span');
    shMeta.className = 'section-sub mono';
    shMeta.textContent = `${totalRows.toLocaleString()} rows · ${fmtBytes(totalBytes)} total`;
    sh.append(shTitle, shMeta);
    summary.append(sh);

    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    const table = document.createElement('table');
    table.className = 'data-table';
    table.innerHTML = '<thead><tr><th>Table Name</th><th>Rows</th><th>Columns</th><th>Size</th><th>Format</th><th>Status</th><th></th></tr></thead>';
    const tbody = document.createElement('tbody');

    for (const entry of state.tables) {
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.value = entry.tableName;
      nameInput.setAttribute('aria-label', `Table name for ${entry.tableName}`);
      nameInput.style.width = '160px';
      nameInput.addEventListener('change', () => {
        handlers.onRenameTable(entry.tableName, nameInput.value);
      });
      tdName.append(nameInput);

      const tdRows = document.createElement('td');
      tdRows.className = 'mono';
      tdRows.textContent = entry.parsed.rows.length.toLocaleString();

      const tdCols = document.createElement('td');
      tdCols.className = 'mono';
      tdCols.textContent = String(entry.parsed.headers.length);

      const tdSize = document.createElement('td');
      tdSize.className = 'mono';
      tdSize.textContent = fmtBytes(entry.bytes.byteLength);

      const tdFmt = document.createElement('td');
      const tags: string[] = [entry.parsed.lineEnding];
      if (entry.parsed.hadBom) tags.push('BOM');
      if (entry.parsed.multilineFieldsCount > 0) tags.push(`${entry.parsed.multilineFieldsCount} multiline`);
      tdFmt.className = 'mono';
      tdFmt.textContent = tags.join(' · ');

      const tdStatus = document.createElement('td');
      const badge = document.createElement('span');
      badge.className = 'badge badge-pass';
      badge.textContent = 'Parsed UTF-8';
      tdStatus.append(badge);

      const tdAct = document.createElement('td');
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn btn-ghost btn-sm';
      rmBtn.setAttribute('aria-label', `Remove table ${entry.tableName}`);
      rmBtn.append(icons.x());
      rmBtn.addEventListener('click', () => handlers.onRemoveTable(entry.tableName));
      tdAct.append(rmBtn);

      tr.append(tdName, tdRows, tdCols, tdSize, tdFmt, tdStatus, tdAct);
      tbody.append(tr);
    }

    table.append(tbody);
    wrap.append(table);
    summary.append(wrap);
    frag.append(summary);

    const footer = document.createElement('div');
    footer.className = 'footer-nav';
    footer.append(document.createElement('span'));
    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'btn btn-primary';
    nextBtn.id = 'next-to-relationships';
    nextBtn.textContent = 'Continue to Relationships →';
    nextBtn.addEventListener('click', handlers.onNext);
    footer.append(nextBtn);
    frag.append(footer);
  }

  return frag;
}
