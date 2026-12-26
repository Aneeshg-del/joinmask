import { CsvParseError, DEFAULT_PARSER_LIMITS, parseCsvBytes, validateInputFileMetadata } from '../csv/parser';
import {
  buildRelationshipId,
  createTableScopedDomain,
  enforceLinkedDomains,
  inferColumnActions,
  inferPrimaryKey,
  renameTableInSchemaState,
  resetUnlinkedColumnDomain,
  suggestPrefix,
  suggestRelationships,
  validateRelationshipCandidate,
  type ManagedRelationship,
  type RelationshipSuggestion,
} from '../engine/relationships';
import { buildSyntheticSampleDataset } from '../engine/sample-data';
import type { ColumnAction, FormulaGuardMode, WorkerInputFile, WorkerRequest, WorkerResponse } from '../types';
import MaskWorker from '../worker/mask.worker?worker&inline';
import { icons } from './icons';
import {
  buildConfigFromState,
  createInitialState,
  invalidateApprovalAndCancel,
  isExportStrictlyAllowed,
  revokeExportApproval,
  revokeOutputs,
  revokeReportBlob,
  terminateActiveWorker,
  type LoadedTableEntry,
  type StudioState,
  type WorkspaceId,
} from './state';
import { renderExportView } from './views/export-view';
import { renderImportView } from './views/import-view';
import { renderMaskingView } from './views/masking-view';
import { renderRelationshipsView } from './views/relationships-view';
import { renderVerifyView } from './views/verify-view';

const NAV_ITEMS: Array<{ id: WorkspaceId; label: string; icon: () => SVGSVGElement }> = [
  { id: 'import', label: 'Import', icon: icons.upload },
  { id: 'relationships', label: 'Relationships', icon: icons.links },
  { id: 'masking', label: 'Masking', icon: icons.sliders },
  { id: 'verify', label: 'Verify', icon: icons.shield },
  { id: 'export', label: 'Export', icon: icons.download },
];

export function mountJoinMaskApp(root: HTMLElement): void {
  const state: StudioState = createInitialState();

  const applyTheme = (): void => {
    document.documentElement.setAttribute('data-theme', state.theme);
  };
  applyTheme();

  const refreshSuggestions = (): void => {
    state.suggestions = suggestRelationships(
      state.tables.map((t) => t.parsed),
      state.primaryKeys,
      state.relationships,
      state.dismissedSuggestionIds
    );
  };

  const syncDomainsSafe = (): boolean => {
    try {
      enforceLinkedDomains(state.columns, state.relationships);
      return true;
    } catch (err) {
      state.relationshipError = err instanceof Error ? err.message : String(err);
      return false;
    }
  };

  const sanitizeUniqueTableName = (raw: string, existingNames: Set<string>): string => {
    const base = raw
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 48) || 'table';
    let candidate = base;
    let i = 2;
    while (existingNames.has(candidate)) {
      candidate = `${base}_${i++}`;
    }
    return candidate;
  };

  /** Ephemeral Web Crypto digest exclusively for the illustrative 8-row Masking preview. */
  const refreshPreviewDigests = async (): Promise<void> => {
    const activeName =
      state.activeMaskTable && state.tables.some((t) => t.tableName === state.activeMaskTable)
        ? state.activeMaskTable
        : state.tables[0]?.tableName;
    if (!activeName) return;
    const entry = state.tables.find((t) => t.tableName === activeName);
    if (!entry) return;
    const actions = Object.prototype.hasOwnProperty.call(state.columns, activeName)
      ? state.columns[activeName]!
      : {};
    const hashKey = `${activeName}:${state.digestHexLength}:${JSON.stringify(actions)}`;
    if (state.previewTableHash === hashKey) return;

    const mySessionId = state.sessionId;
    const myPreviewGen = ++state.previewGeneration;

    const previewMap = Object.create(null) as Record<string, string>;
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      const enc = new TextEncoder();
      const rows = entry.parsed.rows.slice(0, 8);
      for (let c = 0; c < entry.parsed.headers.length; c++) {
        const col = entry.parsed.headers[c]!;
        const act = Object.prototype.hasOwnProperty.call(actions, col) ? actions[col] : undefined;
        if (!act || act.kind !== 'pseudonymize') continue;
        for (const row of rows) {
          const val = row[c] ?? '';
          const key = `${act.domain}\0${val}`;
          if (Object.prototype.hasOwnProperty.call(previewMap, key)) continue;
          const digest = await subtle.digest('SHA-256', enc.encode(`PREVIEW\0${act.domain}\0${val}`));
          if (mySessionId !== state.sessionId || myPreviewGen !== state.previewGeneration) return;
          const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'))
            .join('')
            .slice(0, state.digestHexLength);
          previewMap[key] = hex;
        }
      }
    }
    if (mySessionId !== state.sessionId || myPreviewGen !== state.previewGeneration) return;
    state.previewTableHash = hashKey;
    state.previewPseudoMap = previewMap;
    if (state.activeWorkspace === 'masking') render();
  };

  const ingestTableBytes = (
    items: Array<{ originalName: string; preferredTableName?: string; mimeType: string; bytes: Uint8Array }>
  ): void => {
    state.importError = null;
    invalidateApprovalAndCancel(state, true);

    const existingNames = new Set(state.tables.map((t) => t.tableName));
    let runningBytes = state.tables.reduce((acc, t) => acc + t.bytes.byteLength, 0);
    let runningRows = state.tables.reduce((acc, t) => acc + t.parsed.rows.length, 0);
    const added: LoadedTableEntry[] = [];

    try {
      for (const item of items) {
        if (runningBytes + item.bytes.byteLength > DEFAULT_PARSER_LIMITS.maxTotalBytes) {
          throw new CsvParseError(
            'TOTAL_SIZE_EXCEEDED',
            `Combined file size exceeds ${Math.round(DEFAULT_PARSER_LIMITS.maxTotalBytes / (1024 * 1024))} MiB limit.`,
            'import'
          );
        }
        const tableName = sanitizeUniqueTableName(item.preferredTableName ?? item.originalName, existingNames);
        const parsed = parseCsvBytes(item.bytes, {
          tableName,
          fileName: item.originalName,
          mimeType: item.mimeType,
          limits: DEFAULT_PARSER_LIMITS,
          strict: true,
        });
        if (runningRows + parsed.rows.length > DEFAULT_PARSER_LIMITS.maxTotalRows) {
          throw new CsvParseError(
            'TOTAL_ROWS_EXCEEDED',
            `Combined row count exceeds ${DEFAULT_PARSER_LIMITS.maxTotalRows.toLocaleString()} row limit.`,
            tableName
          );
        }
        existingNames.add(tableName);
        runningBytes += item.bytes.byteLength;
        runningRows += parsed.rows.length;
        added.push({ tableName, originalDisplayName: item.originalName, mimeType: item.mimeType, bytes: item.bytes, parsed });
      }
    } catch (err) {
      state.importError = err instanceof Error ? err.message : String(err);
      render();
      return;
    }

    for (const entry of added) {
      state.tables.push(entry);
      const pk = inferPrimaryKey(entry.parsed);
      state.primaryKeys[entry.tableName] = pk;
      state.columns[entry.tableName] = inferColumnActions(entry.parsed, pk);
    }
    if (!state.activeMaskTable && state.tables[0]) {
      state.activeMaskTable = state.tables[0].tableName;
    }

    refreshSuggestions();
    // Auto-stage high-confidence suggestions as confirmed? NO — require explicit user confirmation!
    render();
    void refreshPreviewDigests();
  };

  const handleImportFiles = async (files: File[]): Promise<void> => {
    if (files.length === 0) return;
    const mySessionId = state.sessionId;
    const myImportGen = ++state.importGeneration;
    state.importError = null;

    // Preflight: validate extension, MIME, empty, individual size, and cumulative size BEFORE arrayBuffer()
    let cumulativeBytes = state.tables.reduce((acc, t) => acc + t.bytes.byteLength, 0);
    try {
      for (const f of files) {
        validateInputFileMetadata('import', f.name, f.type, f.size, DEFAULT_PARSER_LIMITS);
        cumulativeBytes += f.size;
        if (cumulativeBytes > DEFAULT_PARSER_LIMITS.maxTotalBytes) {
          throw new CsvParseError(
            'TOTAL_SIZE_EXCEEDED',
            `Combined file size exceeds ${Math.round(DEFAULT_PARSER_LIMITS.maxTotalBytes / (1024 * 1024))} MiB limit.`,
            'import'
          );
        }
      }
    } catch (err) {
      if (mySessionId !== state.sessionId || myImportGen !== state.importGeneration) return;
      state.importError = err instanceof Error ? err.message : String(err);
      render();
      return;
    }

    const items: Array<{ originalName: string; mimeType: string; bytes: Uint8Array }> = [];
    try {
      for (const f of files) {
        const buf = await f.arrayBuffer();
        if (mySessionId !== state.sessionId || myImportGen !== state.importGeneration) return;
        items.push({ originalName: f.name, mimeType: f.type, bytes: new Uint8Array(buf) });
      }
    } catch (err) {
      if (mySessionId !== state.sessionId || myImportGen !== state.importGeneration) return;
      state.importError = `Failed to read selected file: ${err instanceof Error ? err.message : String(err)}`;
      render();
      return;
    }

    if (mySessionId !== state.sessionId || myImportGen !== state.importGeneration) return;
    ingestTableBytes(items);
  };

  const handleLoadSample = (): void => {
    resetSession(false);
    const enc = new TextEncoder();
    const samples = buildSyntheticSampleDataset();
    ingestTableBytes(
      samples.map((s) => ({
        originalName: s.fileName,
        preferredTableName: s.tableName,
        mimeType: 'text/csv',
        bytes: enc.encode(s.csvText),
      }))
    );
    // Auto-populate confirmed relationships for the built-in synthetic sample so the
    // ER diagram and domain locking shine immediately (users can still edit/unconfirm!)
    const sampleRels = suggestRelationships(
      state.tables.map((t) => t.parsed),
      state.primaryKeys,
      [],
      new Set()
    ).filter((s) => s.confidence === 'high');
    state.relationships = sampleRels.map((s, idx) => ({
      id: buildRelationshipId(s.fromTable, s.fromColumn, s.toTable, s.toColumn),
      name: `link_${idx + 1}`,
      fromTable: s.fromTable,
      fromColumn: s.fromColumn,
      toTable: s.toTable,
      toColumn: s.toColumn,
      domain: s.domain,
      confirmed: true,
      source: 'suggested',
    }));
    syncDomainsSafe();
    refreshSuggestions();
    render();
    void refreshPreviewDigests();
  };

  const resetSession = (shouldRender = true): void => {
    invalidateApprovalAndCancel(state, true);
    revokeReportBlob(state);
    // Preserve strictly monotonic counters across resets so stale async tasks can never leak back
    const prevTheme = state.theme;
    const nextSessionId = state.sessionId + 1;
    const nextImportGen = state.importGeneration + 1;
    const nextPreviewGen = state.previewGeneration + 1;
    const preservedRunCounter = state.runCounter;
    Object.assign(state, createInitialState(), {
      theme: prevTheme,
      sessionId: nextSessionId,
      importGeneration: nextImportGen,
      previewGeneration: nextPreviewGen,
      runCounter: preservedRunCounter,
    });
    if (shouldRender) render();
  };

  const runVerification = (): void => {
    if (state.tables.length === 0) return;

    terminateActiveWorker(state);
    revokeOutputs(state);
    revokeReportBlob(state);
    state.runCounter += 1;
    const runId = state.runCounter;
    const runSessionId = state.sessionId;
    state.activeRunId = runId;
    state.running = true;
    state.errorMessage = null;
    state.progressPercent = 8;
    state.progressStage = 'starting';
    state.progressDetail = 'Transferring local CSV buffers to Web Worker…';
    state.activeWorkspace = 'verify';
    render();

    const worker = new MaskWorker();
    state.activeWorker = worker;

    const files: WorkerInputFile[] = [];
    const transferables: Transferable[] = [];
    for (const t of state.tables) {
      const copy = new ArrayBuffer(t.bytes.byteLength);
      new Uint8Array(copy).set(t.bytes);
      files.push({
        tableName: t.tableName,
        fileName: `${t.tableName}.csv`,
        mimeType: t.mimeType,
        buffer: copy,
      });
      transferables.push(copy);
    }

    const config = buildConfigFromState(state, DEFAULT_PARSER_LIMITS);
    const req: WorkerRequest = { type: 'run', runId, files, config };

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (!msg || msg.runId !== state.activeRunId || runSessionId !== state.sessionId) {
        state.staleResultsIgnored += 1;
        return;
      }

      if (msg.type === 'progress') {
        state.progressStage = msg.stage;
        state.progressDetail = msg.detail;
        state.progressPercent = msg.percent;
        render();
        return;
      }

      worker.terminate();
      state.activeWorker = null;
      state.activeRunId = null;
      state.running = false;
      state.lastRunIdAccepted = msg.runId;

      if (msg.type === 'error') {
        state.errorMessage = `${msg.errorName}: ${msg.message}`;
        state.report = null;
        revokeOutputs(state);
        state.localApprovalBinding = null;
        render();
        return;
      }

      const allowUiOutputs =
        msg.report.exportAllowed &&
        msg.report.integrity.status === 'PASS' &&
        msg.report.residuals.confirmed.total === 0 &&
        !msg.report.maskingReview.requiresAcknowledgment &&
        !msg.report.maskingReview.staleAcknowledgmentRejected &&
        msg.report.maskingReview.status !== 'BLOCKED';

      state.outputs = allowUiOutputs
        ? msg.outputs.map((out) => ({
            name: out.name,
            fileName: out.fileName,
            byteLength: out.byteLength,
            rowCount: out.rowCount,
            url: URL.createObjectURL(new Blob([out.buffer], { type: 'text/csv;charset=utf-8' })),
          }))
        : [];
      state.report = msg.report;
      state.localApprovalBinding = msg.approvalBinding;
      state.progressPercent = 100;
      render();
    });

    worker.addEventListener('error', (ev) => {
      if (state.activeRunId !== runId || runSessionId !== state.sessionId) {
        state.staleResultsIgnored += 1;
        return;
      }
      worker.terminate();
      state.activeWorker = null;
      state.activeRunId = null;
      state.running = false;
      state.errorMessage = ev.message || 'Web Worker encountered an unexpected error.';
      state.report = null;
      revokeOutputs(state);
      revokeReportBlob(state);
      state.localApprovalBinding = null;
      render();
    });

    worker.postMessage(req, transferables);
  };

  const getStepDotClass = (id: WorkspaceId): string => {
    if (id === 'import') return state.tables.length > 0 ? 'done' : '';
    if (id === 'relationships') {
      if (state.relationships.some((r) => r.confirmed)) return 'done';
      if (state.suggestions.length > 0) return 'warn';
      return '';
    }
    if (id === 'masking') return state.tables.length > 0 ? 'done' : '';
    if (id === 'verify') {
      if (!state.report) return '';
      if (state.report.integrity.status === 'FAIL' || state.report.maskingReview.blockedByConfirmedResiduals) return 'fail';
      if (state.report.maskingReview.requiresAcknowledgment) return 'warn';
      return 'done';
    }
    if (id === 'export') {
      if (!state.report) return '';
      return isExportStrictlyAllowed(state) ? 'done' : 'fail';
    }
    return '';
  };

  const navigateTo = (next: WorkspaceId): void => {
    if (state.activeWorkspace === 'export' && next !== 'export') {
      revokeReportBlob(state);
    }
    state.activeWorkspace = next;
    render();
    if (next === 'masking') void refreshPreviewDigests();
  };

  const render = (): void => {
    // Preserve keyboard focus across re-renders (accessibility & smooth keyboard workflow)
    const activeEl = document.activeElement as HTMLElement | null;
    const focusId = activeEl?.id || null;
    const focusSelStart =
      activeEl instanceof HTMLInputElement && (activeEl.type === 'text' || activeEl.type === 'search')
        ? activeEl.selectionStart
        : null;
    const focusSelEnd =
      activeEl instanceof HTMLInputElement && (activeEl.type === 'text' || activeEl.type === 'search')
        ? activeEl.selectionEnd
        : null;

    root.replaceChildren();

    const skip = document.createElement('a');
    skip.href = '#workspace-main';
    skip.className = 'skip-link';
    skip.textContent = 'Skip to workspace';

    const shell = document.createElement('div');
    shell.className = 'studio-shell';

    // Topbar
    const topbar = document.createElement('header');
    topbar.className = 'topbar';

    const brand = document.createElement('div');
    brand.className = 'brand';
    brand.append(icons.logo(), document.createTextNode('JoinMask'));
    const tag = document.createElement('span');
    tag.className = 'brand-tag';
    tag.textContent = 'Local Studio';
    brand.append(tag);

    const actions = document.createElement('div');
    actions.className = 'topbar-actions';

    const pill = document.createElement('span');
    pill.className = 'offline-pill';
    pill.append(icons.lock(), document.createTextNode('Offline · Zero Upload'));

    const themeBtn = document.createElement('button');
    themeBtn.type = 'button';
    themeBtn.className = 'btn btn-ghost btn-sm';
    themeBtn.id = 'theme-toggle-btn';
    themeBtn.setAttribute('aria-label', state.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    themeBtn.append(state.theme === 'dark' ? icons.sun() : icons.moon());
    themeBtn.addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
      render();
    });

    actions.append(pill, themeBtn);
    topbar.append(brand, actions);

    // Body
    const body = document.createElement('div');
    body.className = 'studio-body';

    // Side Rail
    const rail = document.createElement('aside');
    rail.className = 'rail';
    rail.setAttribute('aria-label', 'Workflow steps');

    const navList = document.createElement('div');
    navList.className = 'nav-list';
    navList.setAttribute('role', 'tablist');
    navList.setAttribute('aria-orientation', 'vertical');

    NAV_ITEMS.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nav-btn';
      btn.id = `nav-${item.id}`;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(state.activeWorkspace === item.id));
      const left = document.createElement('span');
      left.className = 'nav-btn-left';
      left.append(item.icon(), document.createTextNode(item.label));
      const dot = document.createElement('span');
      const dotCls = getStepDotClass(item.id);
      dot.className = `step-dot${dotCls ? ` ${dotCls}` : ''}`;
      dot.setAttribute('aria-hidden', 'true');
      btn.append(left, dot);
      btn.addEventListener('click', () => {
        navigateTo(item.id);
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
          e.preventDefault();
          const next = NAV_ITEMS[(idx + 1) % NAV_ITEMS.length]!;
          navigateTo(next.id);
          document.getElementById(`nav-${next.id}`)?.focus();
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const prev = NAV_ITEMS[(idx - 1 + NAV_ITEMS.length) % NAV_ITEMS.length]!;
          navigateTo(prev.id);
          document.getElementById(`nav-${prev.id}`)?.focus();
        }
      });
      navList.append(btn);
    });

    const limitsBox = document.createElement('div');
    limitsBox.className = 'rail-limits';
    limitsBox.innerHTML =
      '<strong>8 GB Guardrails</strong>' +
      `Max ${Math.round(DEFAULT_PARSER_LIMITS.maxFileSizeBytes / (1024 * 1024))} MiB / file<br/>` +
      `Max ${DEFAULT_PARSER_LIMITS.maxRowsPerTable.toLocaleString()} rows / table<br/>` +
      `Max ${DEFAULT_PARSER_LIMITS.maxTotalRows.toLocaleString()} rows total<br/>` +
      'UTF-8 CSV · Ephemeral keys';

    rail.append(navList, limitsBox);

    // Main Canvas
    const main = document.createElement('main');
    main.className = 'canvas';
    main.id = 'workspace-main';
    main.tabIndex = -1;

    if (state.activeWorkspace === 'import') {
      main.append(
        renderImportView(state, {
          onImportFiles: (files) => void handleImportFiles(files),
          onLoadSample: handleLoadSample,
          onRemoveTable: (tableName) => {
            invalidateApprovalAndCancel(state, true);
            const removedRels = state.relationships.filter((r) => r.fromTable === tableName || r.toTable === tableName);
            state.tables = state.tables.filter((t) => t.tableName !== tableName);
            delete state.primaryKeys[tableName];
            delete state.columns[tableName];
            state.relationships = state.relationships.filter((r) => r.fromTable !== tableName && r.toTable !== tableName);
            // Restore stale shared domains on surviving FK columns from removed relationships
            for (const r of removedRels) {
              if (r.fromTable !== tableName) resetUnlinkedColumnDomain(state.columns, state.relationships, r.fromTable, r.fromColumn);
            }
            if (state.activeMaskTable === tableName) {
              state.activeMaskTable = state.tables[0]?.tableName ?? null;
            }
            refreshSuggestions();
            render();
          },
          onRenameTable: (oldName, newRaw) => {
            const clean = newRaw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
            if (!clean || clean === oldName || state.tables.some((t) => t.tableName === clean)) {
              render();
              return;
            }
            invalidateApprovalAndCancel(state, true);
            const entry = state.tables.find((t) => t.tableName === oldName);
            if (entry) {
              entry.tableName = clean;
              entry.parsed.name = clean;
            }
            state.relationships = renameTableInSchemaState(
              oldName,
              clean,
              state.primaryKeys,
              state.columns,
              state.relationships
            );
            syncDomainsSafe();
            if (state.activeMaskTable === oldName) state.activeMaskTable = clean;
            refreshSuggestions();
            render();
          },
          onResetSession: () => resetSession(true),
          onNext: () => {
            state.activeWorkspace = 'relationships';
            render();
          },
        })
      );
    } else if (state.activeWorkspace === 'relationships') {
      main.append(
        renderRelationshipsView(state, {
          onSelectEdge: (edgeId) => {
            state.selectedEdgeId = state.selectedEdgeId === edgeId ? null : edgeId;
            render();
          },
          onChangePrimaryKey: (tableName, pkColumn) => {
            invalidateApprovalAndCancel(state, true);
            state.relationshipError = null;
            state.primaryKeys[tableName] = pkColumn;
            // Remove relationships invalidated by PK change and reset their stale shared FK domains
            const invalidated = state.relationships.filter(
              (r) => (r.toTable === tableName && r.toColumn !== pkColumn) || (r.fromTable === tableName && r.fromColumn === pkColumn)
            );
            state.relationships = state.relationships.filter((r) => !invalidated.includes(r));
            for (const r of invalidated) {
              resetUnlinkedColumnDomain(state.columns, state.relationships, r.fromTable, r.fromColumn);
            }
            const cols = Object.prototype.hasOwnProperty.call(state.columns, tableName) ? state.columns[tableName] : undefined;
            if (cols && cols[pkColumn]?.kind !== 'pseudonymize') {
              const dom = createTableScopedDomain(tableName, pkColumn);
              cols[pkColumn] = { kind: 'pseudonymize', domain: dom, prefix: suggestPrefix(pkColumn, tableName) };
            }
            refreshSuggestions();
            render();
          },
          onAcceptSuggestion: (s: RelationshipSuggestion) => {
            state.relationshipError = null;
            const check = validateRelationshipCandidate(
              s.fromTable,
              s.fromColumn,
              s.toTable,
              s.toColumn,
              s.domain,
              state.primaryKeys,
              state.relationships
            );
            if (!check.ok) {
              state.relationshipError = check.message ?? 'Cannot accept conflicting relationship.';
              render();
              return;
            }
            const rel: ManagedRelationship = {
              id: buildRelationshipId(s.fromTable, s.fromColumn, s.toTable, s.toColumn),
              name: `link_${state.relationships.length + 1}`,
              fromTable: s.fromTable,
              fromColumn: s.fromColumn,
              toTable: s.toTable,
              toColumn: s.toColumn,
              domain: check.resolvedDomain ?? s.domain,
              confirmed: true,
              source: 'suggested',
            };
            const prevRels = state.relationships;
            state.relationships = [...prevRels, rel];
            if (!syncDomainsSafe()) {
              state.relationships = prevRels;
              render();
              return;
            }
            invalidateApprovalAndCancel(state, true);
            refreshSuggestions();
            render();
          },
          onDismissSuggestion: (id) => {
            state.dismissedSuggestionIds.add(id);
            refreshSuggestions();
            render();
          },
          onAddManual: (fromTable, fromColumn, toTable, toColumn, domain) => {
            state.relationshipError = null;
            const check = validateRelationshipCandidate(
              fromTable,
              fromColumn,
              toTable,
              toColumn,
              domain,
              state.primaryKeys,
              state.relationships
            );
            if (!check.ok) {
              state.relationshipError = check.message ?? 'Invalid relationship declaration.';
              render();
              return;
            }
            const rel: ManagedRelationship = {
              id: buildRelationshipId(fromTable, fromColumn, toTable, toColumn),
              name: `link_${state.relationships.length + 1}`,
              fromTable,
              fromColumn,
              toTable,
              toColumn,
              domain: check.resolvedDomain ?? domain,
              confirmed: true,
              source: 'manual',
            };
            const prevRels = state.relationships;
            state.relationships = [...prevRels, rel];
            if (!syncDomainsSafe()) {
              state.relationships = prevRels;
              render();
              return;
            }
            invalidateApprovalAndCancel(state, true);
            refreshSuggestions();
            render();
          },
          onToggleConfirm: (relId, confirmed) => {
            state.relationshipError = null;
            const idx = state.relationships.findIndex((r) => r.id === relId);
            if (idx < 0) return;
            const rel = state.relationships[idx]!;
            if (confirmed) {
              // Revalidate before reconfirmation to prevent stale/conflicting domains or PK violations
              const check = validateRelationshipCandidate(
                rel.fromTable,
                rel.fromColumn,
                rel.toTable,
                rel.toColumn,
                rel.domain,
                state.primaryKeys,
                state.relationships,
                rel.id
              );
              if (!check.ok) {
                state.relationshipError = check.message ?? 'Cannot reconfirm invalid relationship.';
                render();
                return;
              }
              const prevRels = state.relationships;
              const nextRels = prevRels.map((r, i) =>
                i === idx ? { ...r, confirmed: true, domain: check.resolvedDomain ?? r.domain } : r
              );
              state.relationships = nextRels;
              if (!syncDomainsSafe()) {
                state.relationships = prevRels;
                render();
                return;
              }
              invalidateApprovalAndCancel(state, true);
            } else {
              invalidateApprovalAndCancel(state, true);
              state.relationships = state.relationships.map((r, i) => (i === idx ? { ...r, confirmed: false } : r));
              // Clear stale shared domain from unconfirmed FK column
              resetUnlinkedColumnDomain(state.columns, state.relationships, rel.fromTable, rel.fromColumn);
              syncDomainsSafe();
            }
            render();
          },
          onRemoveRelationship: (relId) => {
            state.relationshipError = null;
            const removed = state.relationships.find((r) => r.id === relId);
            if (!removed) return;
            invalidateApprovalAndCancel(state, true);
            state.relationships = state.relationships.filter((r) => r.id !== relId);
            resetUnlinkedColumnDomain(state.columns, state.relationships, removed.fromTable, removed.fromColumn);
            syncDomainsSafe();
            refreshSuggestions();
            render();
          },
          onBack: () => {
            state.activeWorkspace = 'import';
            render();
          },
          onNext: () => {
            state.activeWorkspace = 'masking';
            render();
            void refreshPreviewDigests();
          },
        })
      );
    } else if (state.activeWorkspace === 'masking') {
      main.append(
        renderMaskingView(state, {
          onSelectTable: (tableName) => {
            state.activeMaskTable = tableName;
            render();
            void refreshPreviewDigests();
          },
          onUpdateColumnAction: (tableName, colName, action: ColumnAction) => {
            invalidateApprovalAndCancel(state, true);
            if (!Object.prototype.hasOwnProperty.call(state.columns, tableName)) {
              state.columns[tableName] = Object.create(null);
            }
            state.columns[tableName]![colName] = action;
            syncDomainsSafe();
            render();
            void refreshPreviewDigests();
          },
          onChangeDigestBits: (hexLen) => {
            invalidateApprovalAndCancel(state, true);
            state.digestHexLength = hexLen;
            render();
            void refreshPreviewDigests();
          },
          onChangeFormulaGuard: (mode: FormulaGuardMode) => {
            invalidateApprovalAndCancel(state, true);
            state.formulaGuard = mode;
            render();
          },
          onChangeNullTokens: (extra) => {
            invalidateApprovalAndCancel(state, true);
            state.extraNullTokensInput = extra;
            render();
          },
          onToggleShowRawPreview: (show) => {
            state.showRawPreview = show;
            render();
          },
          onBack: () => navigateTo('relationships'),
          onRunVerify: runVerification,
        })
      );
    } else if (state.activeWorkspace === 'verify') {
      main.append(
        renderVerifyView(state, {
          onRun: runVerification,
          onCancel: () => {
            invalidateApprovalAndCancel(state, true);
            state.progressDetail = 'Run cancelled. No outputs exported.';
            state.errorMessage = 'Verification run cancelled by user.';
            render();
          },
          onToggleAck: (scope, checked) => {
            revokeExportApproval(state, scope, checked);
            render();
          },
          onBack: () => navigateTo('masking'),
          onGoExport: () => navigateTo('export'),
        })
      );
    } else {
      main.append(
        renderExportView(state, {
          onBackToVerify: () => navigateTo('verify'),
          onResetSession: () => resetSession(true),
        })
      );
    }

    body.append(rail, main);
    shell.append(topbar, body);
    root.append(skip, shell);

    // Restore keyboard focus after render
    if (focusId) {
      const nextFocus = document.getElementById(focusId);
      if (nextFocus) {
        nextFocus.focus({ preventScroll: true });
        if (nextFocus instanceof HTMLInputElement && focusSelStart !== null && focusSelEnd !== null) {
          try {
            nextFocus.setSelectionRange(focusSelStart, focusSelEnd);
          } catch { /* non-text inputs */ }
        }
      }
    }

    // Expose non-sensitive diagnostics for automated verification only (never keys/raw rows)
    (window as unknown as { __JOINMASK_DEBUG__?: unknown }).__JOINMASK_DEBUG__ = {
      activeWorkspace: state.activeWorkspace,
      running: state.running,
      sessionId: state.sessionId,
      importGeneration: state.importGeneration,
      previewGeneration: state.previewGeneration,
      lastRunIdAccepted: state.lastRunIdAccepted,
      cancelledCount: state.cancelledCount,
      staleResultsIgnored: state.staleResultsIgnored,
      outputsCount: state.outputs.length,
      reportBlobUrlActive: Boolean(state.reportBlobUrl),
      exportAllowed: isExportStrictlyAllowed(state),
      report: state.report,
    };
  };

  render();
}
