import { parseCsvBytes, CsvParseError } from '../csv/parser';
import { applyFormulaGuard, serializeCsv } from '../csv/serializer';
import { SessionPseudonymizer, type DigestFunction } from '../crypto/pseudonymizer';
import type {
  MaskedTableOutput,
  MaskingConfig,
  MemorySnapshot,
  ParsedTable,
  PipelineResult,
  WorkerInputFile,
} from '../types';
import { buildSafeExportFileName, validateSchema } from './schema';
import { verifyMaskedOutputs, type TableMaskStats } from './verifier';

interface PerformanceWithMemory extends Performance {
  memory?: {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
  };
}

export function captureMemorySnapshot(): MemorySnapshot {
  const perf = globalThis.performance as PerformanceWithMemory | undefined;
  if (perf?.memory) {
    return {
      source: 'performance.memory (Chromium non-standard JS heap)',
      available: true,
      usedJSHeapBytes: perf.memory.usedJSHeapSize,
      totalJSHeapBytes: perf.memory.totalJSHeapSize,
      jsHeapLimitBytes: perf.memory.jsHeapSizeLimit,
      note: 'Reflects V8 JS heap for this execution context only; excludes native buffers outside heap accounting and other threads.',
    };
  }

  const proc = (globalThis as { process?: { memoryUsage?: () => { heapUsed: number; heapTotal: number; rss: number } } }).process;
  if (proc?.memoryUsage) {
    const mu = proc.memoryUsage();
    return {
      source: 'process.memoryUsage (Node.js)',
      available: true,
      usedJSHeapBytes: mu.heapUsed,
      totalJSHeapBytes: mu.heapTotal,
      jsHeapLimitBytes: mu.rss,
      note: 'Node.js heapUsed/heapTotal; jsHeapLimitBytes slot holds process RSS for diagnostic reference.',
    };
  }

  return {
    source: 'unavailable',
    available: false,
    usedJSHeapBytes: null,
    totalJSHeapBytes: null,
    jsHeapLimitBytes: null,
    note: 'Browser does not expose performance.memory in this execution context.',
  };
}

export interface PipelineOptions {
  onProgress?: (stage: string, detail: string) => void;
  /** Exclusively for collision unit/regression tests. */
  customDigestForTest?: DigestFunction;
}

export async function runMaskingPipeline(
  files: WorkerInputFile[],
  config: MaskingConfig,
  options: PipelineOptions = {}
): Promise<PipelineResult> {
  const totalStart = performance.now();
  const memoryBefore = captureMemorySnapshot();
  const progress = options.onProgress ?? (() => {});

  // Stage 1: Validate total input size, index files, and compute SHA-256 input digests for ack binding
  const validateStart = performance.now();
  let totalSourceBytes = 0;
  const fileMap = new Map<string, WorkerInputFile>();
  const inputDigestsByTable = new Map<string, string>();
  for (const f of files) {
    totalSourceBytes += f.buffer.byteLength;
    if (totalSourceBytes > config.limits.maxTotalBytes) {
      throw new CsvParseError(
        'TOTAL_SIZE_EXCEEDED',
        `Total input size (${totalSourceBytes} bytes) exceeds limit (${config.limits.maxTotalBytes} bytes).`,
        f.tableName
      );
    }
    if (fileMap.has(f.tableName)) {
      throw new CsvParseError('DUPLICATE_TABLE_FILE', `Duplicate input file for table "${f.tableName}".`, f.tableName);
    }
    fileMap.set(f.tableName, f);
    const digestBuf = await globalThis.crypto.subtle.digest('SHA-256', f.buffer);
    const hex = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('');
    inputDigestsByTable.set(f.tableName, hex);
  }
  const validateAndReadMs = performance.now() - validateStart;

  // Stage 2: Bounded RFC 4180 CSV parsing
  progress('parse', `Parsing ${files.length} CSV file(s)...`);
  const parseStart = performance.now();
  const sourceTables = new Map<string, ParsedTable>();
  const headersByTable = new Map<string, string[]>();
  let totalSourceRows = 0;

  for (const tableSchema of config.schema.tables) {
    const file = fileMap.get(tableSchema.name);
    if (!file) {
      throw new Error(`Missing required input file for table "${tableSchema.name}".`);
    }
    // Never pass original user paths into parser diagnostics; use declared table basename.
    const safeInputName = `${tableSchema.name}.csv`;
    const parsed = parseCsvBytes(new Uint8Array(file.buffer), {
      tableName: tableSchema.name,
      fileName: file.fileName.toLowerCase().endsWith('.csv') ? safeInputName : file.fileName.slice(file.fileName.lastIndexOf('/') + 1),
      mimeType: file.mimeType,
      limits: config.limits,
      strict: config.strictCsv,
    });
    totalSourceRows += parsed.rows.length;
    if (totalSourceRows > config.limits.maxTotalRows) {
      throw new CsvParseError(
        'TOTAL_ROWS_EXCEEDED',
        `Combined row count (${totalSourceRows}) exceeds limit (${config.limits.maxTotalRows}).`,
        tableSchema.name
      );
    }
    sourceTables.set(tableSchema.name, parsed);
    headersByTable.set(tableSchema.name, parsed.headers);
  }
  validateSchema(config, headersByTable);
  const parseMs = performance.now() - parseStart;

  // Stage 3: Domain-separated HMAC-SHA256 pseudonymization + drop/redact/retain + formula guard
  progress('mask', `Pseudonymizing ${totalSourceRows.toLocaleString()} rows with HMAC-SHA256...`);
  const maskStart = performance.now();
  const pseudoOpts = {
    digestHexLength: config.digestHexLength,
    maxCollisionAttempts: config.maxCollisionAttempts,
    nullTokens: config.nullTokens,
    maxCollisionSamples: config.maxReportSamples,
    ...(config.testKeyBytes ? { testKeyBytes: config.testKeyBytes } : {}),
    ...(options.customDigestForTest ? { customDigestForTest: options.customDigestForTest } : {}),
  };
  const pseudonymizer = await SessionPseudonymizer.create(pseudoOpts);

  const domainColumns = new Map<string, Array<{ table: string; colIdx: number; prefix: string }>>();
  for (const tableSchema of config.schema.tables) {
    const src = sourceTables.get(tableSchema.name)!;
    for (const [colName, action] of Object.entries(tableSchema.columns)) {
      if (action.kind !== 'pseudonymize') continue;
      const colIdx = src.headers.indexOf(colName);
      if (colIdx < 0) continue;
      let list = domainColumns.get(action.domain);
      if (!list) {
        list = [];
        domainColumns.set(action.domain, list);
      }
      list.push({ table: tableSchema.name, colIdx, prefix: action.prefix ?? '' });
    }
  }

  for (const [domain, refs] of domainColumns) {
    const distinctValues = new Set<string>();
    const prefix = refs[0]?.prefix ?? '';
    for (const ref of refs) {
      const rows = sourceTables.get(ref.table)!.rows;
      for (let r = 0; r < rows.length; r++) {
        distinctValues.add(rows[r]?.[ref.colIdx] ?? '');
      }
    }
    await pseudonymizer.warmBatch(domain, distinctValues, prefix, 64);
  }

  const maskedHeadersByTable = new Map<string, string[]>();
  const maskedRowsByTable = new Map<string, string[][]>();
  const maskStatsByTable = new Map<string, TableMaskStats>();

  for (const tableSchema of config.schema.tables) {
    const src = sourceTables.get(tableSchema.name)!;
    const droppedColumns: string[] = [];
    const redactedColumns: string[] = [];
    const pseudonymizedColumns: string[] = [];
    const retainedColumns: string[] = [];
    const unreviewedFreeTextColumns: string[] = [];

    const keepIndices: number[] = [];
    const outHeaders: string[] = [];
    const actions: Array<{ kind: 'pseudonymize' | 'redact' | 'retain'; domain?: string; prefix?: string; replacement?: string }> = [];

    for (let c = 0; c < src.headers.length; c++) {
      const colName = src.headers[c]!;
      const action = tableSchema.columns[colName];
      if (!action) {
        // Defense-in-depth (validateSchema already fails closed)
        throw new Error(`Missing explicit column action rule for "${tableSchema.name}.${colName}".`);
      }
      if (action.kind === 'drop') {
        droppedColumns.push(colName);
        continue;
      }
      if (action.kind === 'redact') {
        redactedColumns.push(colName);
      } else if (action.kind === 'pseudonymize') {
        pseudonymizedColumns.push(colName);
      } else if (action.kind === 'retain') {
        retainedColumns.push(colName);
        // Gate ALL retained columns requiring review independently of the freeText flag.
        if (action.reviewed !== true) {
          unreviewedFreeTextColumns.push(colName);
        }
      }
      keepIndices.push(c);
      outHeaders.push(colName);
      actions.push(action);
    }

    let sourceFormulaLikeCells = 0;
    let neutralizedFormulaCells = 0;
    let formulaMutatedKeyCells = 0;

    const outRows: string[][] = new Array(src.rows.length);
    const keepLen = keepIndices.length;

    for (let r = 0; r < src.rows.length; r++) {
      const srcRow = src.rows[r]!;
      const outRow: string[] = new Array(keepLen);

      for (let k = 0; k < keepLen; k++) {
        const srcVal = srcRow[keepIndices[k]!] ?? '';
        const act = actions[k]!;
        let nextVal = srcVal;

        if (act.kind === 'pseudonymize') {
          nextVal = await pseudonymizer.pseudonymize(act.domain!, srcVal, act.prefix);
          // Formula neutralization MUST NEVER silently mutate a key value's semantics.
          const keyCheck = applyFormulaGuard(nextVal, config.formulaGuard, config.allowSignedNumericLiterals);
          if (keyCheck.neutralized || keyCheck.value !== nextVal) {
            formulaMutatedKeyCells++;
          }
          outRow[k] = nextVal;
          continue;
        }

        if (act.kind === 'redact') {
          if (srcVal.length > 0 && !pseudonymizer.isNullOrEmpty(srcVal)) {
            nextVal = act.replacement ?? '[REDACTED]';
          }
        }

        const guarded = applyFormulaGuard(nextVal, config.formulaGuard, config.allowSignedNumericLiterals);
        if (guarded.detected) sourceFormulaLikeCells++;
        if (guarded.neutralized) neutralizedFormulaCells++;
        outRow[k] = guarded.value;
      }

      outRows[r] = outRow;
    }

    maskedHeadersByTable.set(tableSchema.name, outHeaders);
    maskedRowsByTable.set(tableSchema.name, outRows);
    maskStatsByTable.set(tableSchema.name, {
      droppedColumns,
      redactedColumns,
      pseudonymizedColumns,
      retainedColumns,
      unreviewedFreeTextColumns,
      formulaMutatedKeyCells,
      sourceFormulaLikeCells,
      neutralizedFormulaCells,
    });
  }
  const maskAndPseudonymizeMs = performance.now() - maskStart;

  // Stage 4: Serialize fresh masked CSV outputs with sanitized filenames
  progress('serialize', 'Serializing masked CSV outputs...');
  const serializeStart = performance.now();
  const encoder = new TextEncoder();
  const candidateOutputs: MaskedTableOutput[] = [];
  const maskedCsvByTable = new Map<string, string>();
  let totalMaskedRows = 0;
  let totalMaskedBytes = 0;

  for (const tableSchema of config.schema.tables) {
    const outHeaders = maskedHeadersByTable.get(tableSchema.name)!;
    const outRows = maskedRowsByTable.get(tableSchema.name)!;
    const csvText = serializeCsv(outHeaders, outRows);
    const byteLength = encoder.encode(csvText).byteLength;
    const safeFileName = buildSafeExportFileName(tableSchema.name);

    maskedCsvByTable.set(tableSchema.name, csvText);
    totalMaskedRows += outRows.length;
    totalMaskedBytes += byteLength;

    candidateOutputs.push({
      name: tableSchema.name,
      fileName: safeFileName,
      csvText,
      byteLength,
      rowCount: outRows.length,
    });
  }
  maskedRowsByTable.clear();
  const serializeMs = performance.now() - serializeStart;

  // Stage 5: Independent reparse, integrity checks, masking review & residual scan
  progress('verify', 'Independently reparsing and verifying generated CSVs...');
  const verification = await verifyMaskedOutputs(
    config,
    sourceTables,
    maskedCsvByTable,
    maskStatsByTable,
    pseudonymizer,
    inputDigestsByTable
  );

  const collisions = pseudonymizer.getCollisionReport(verification.labelMaps.domainLabels);
  const crypto = pseudonymizer.getCryptoInfo();

  // Ephemeral session hygiene: clear forward/reverse maps immediately upon completion
  pseudonymizer.clearSessionMaps();

  if (collisions.totalUnresolvedCollisions > 0) {
    verification.integrity.status = 'FAIL';
    verification.integrity.failures.push(
      `Detected ${collisions.totalUnresolvedCollisions} unresolved output identifier collision(s).`
    );
  }
  const exportAllowed =
    verification.exportAllowed &&
    verification.integrity.status === 'PASS' &&
    verification.residuals.confirmed.total === 0 &&
    !verification.maskingReview.requiresAcknowledgment &&
    !verification.maskingReview.staleAcknowledgmentRejected &&
    verification.maskingReview.status !== 'BLOCKED';

  // Fail-closed: withhold ALL downloadable outputs when export is disallowed
  const outputs = exportAllowed ? candidateOutputs : [];
  const exportedFileLabels = exportAllowed
    ? config.schema.tables.map((t) => `masked_${verification.labelMaps.tableLabels.get(t.name) ?? 'table'}.csv`)
    : [];

  const memoryAfter = captureMemorySnapshot();
  const totalMs = performance.now() - totalStart;

  return {
    outputs,
    approvalBinding: {
      runFingerprint: verification.runFingerprint,
    },
    report: {
      reportRedaction: 'generic_labels_v1',
      integrity: verification.integrity,
      maskingReview: verification.maskingReview,
      exportAllowed,
      nullTokenConfigSummary: {
        count: config.nullTokens.length,
        includesEmptyString: config.nullTokens.includes(''),
        customTokenCount: config.nullTokens.filter((t) => t !== '').length,
      },
      exportedFileLabels,
      tables: verification.tables,
      relationships: verification.relationships,
      domainIsolation: verification.domainIsolation,
      collisions,
      residuals: verification.residuals,
      crypto,
      timingMs: {
        total: Number(totalMs.toFixed(2)),
        validateAndRead: Number(validateAndReadMs.toFixed(2)),
        parse: Number(parseMs.toFixed(2)),
        maskAndPseudonymize: Number(maskAndPseudonymizeMs.toFixed(2)),
        serialize: Number(serializeMs.toFixed(2)),
        independentVerify: Number(verification.independentVerifyMs.toFixed(2)),
        residualScan: Number(verification.residualScanMs.toFixed(2)),
      },
      memoryBefore,
      memoryAfter,
      totalSourceRows,
      totalMaskedRows,
      totalSourceBytes,
      totalMaskedBytes,
      disclaimers: [
        'Pseudonymization is NOT guaranteed anonymity: quasi-identifiers, distributions, timing, amounts, and free-text fields may still permit re-identification.',
        'Integrity PASS verifies structural and relational preservation only — it does NOT mean the output is safe to disclose.',
        'Original data, ephemeral session keys, and identifier mappings are never persisted.',
        'Memory measurements reflect only the APIs exposed by the host runtime (e.g. V8 heap) and may omit cross-thread or native allocations.',
      ],
    },
  };
}
