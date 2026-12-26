import { ResidualMatcher } from '../csv/aho-corasick';
import { isFormulaLikeValue } from '../csv/serializer';
import { independentReparseCsv, type IndependentlyParsedCsv } from '../csv/verify-parser';
import type { SessionPseudonymizer } from '../crypto/pseudonymizer';
import type {
  AcknowledgmentScope,
  DomainIsolationReport,
  IntegrityReport,
  MaskingConfig,
  MaskingReviewReport,
  ParsedTable,
  RelationshipReport,
  ResidualConfidence,
  ResidualMatchSample,
  ResidualMatchType,
  ResidualReport,
  TableRowReport,
  TableSchema,
} from '../types';

export interface TableMaskStats {
  droppedColumns: string[];
  redactedColumns: string[];
  pseudonymizedColumns: string[];
  retainedColumns: string[];
  unreviewedFreeTextColumns: string[];
  formulaMutatedKeyCells: number;
  sourceFormulaLikeCells: number;
  neutralizedFormulaCells: number;
}

export interface LabelMaps {
  tableLabels: Map<string, string>;
  columnLabels: Map<string, string>; // key: `${tableName}\0${colName}` -> `col_N`
  domainLabels: Map<string, string>;
  relationshipLabels: Map<string, string>;
}

export function buildGenericLabelMaps(
  config: Omit<MaskingConfig, 'testKeyBytes'>,
  sourceTables: Map<string, ParsedTable>
): LabelMaps {
  const tableLabels = new Map<string, string>();
  const columnLabels = new Map<string, string>();
  const domainLabels = new Map<string, string>();
  const relationshipLabels = new Map<string, string>();

  let domainCounter = 1;
  config.schema.tables.forEach((t, idx) => {
    tableLabels.set(t.name, `table_${idx + 1}`);
    const src = sourceTables.get(t.name);
    const headers = src ? src.headers : Object.keys(t.columns);
    headers.forEach((h, cIdx) => {
      columnLabels.set(`${t.name}\0${h}`, `col_${cIdx + 1}`);
    });
    for (const action of Object.values(t.columns)) {
      if (action.kind === 'pseudonymize' && !domainLabels.has(action.domain)) {
        domainLabels.set(action.domain, `domain_${domainCounter++}`);
      }
    }
  });

  config.schema.relationships.forEach((rel, idx) => {
    relationshipLabels.set(rel.name, `rel_${idx + 1}`);
    if (!domainLabels.has(rel.domain)) {
      domainLabels.set(rel.domain, `domain_${domainCounter++}`);
    }
  });

  return { tableLabels, columnLabels, domainLabels, relationshipLabels };
}

export interface VerificationResult {
  integrity: IntegrityReport;
  maskingReview: MaskingReviewReport;
  /** Local-only SHA-256 binding excluded from shareable VerificationReport by default. */
  runFingerprint: string;
  exportAllowed: boolean;
  labelMaps: LabelMaps;
  tables: TableRowReport[];
  relationships: RelationshipReport[];
  domainIsolation: DomainIsolationReport[];
  residuals: ResidualReport;
  independentVerifyMs: number;
  residualScanMs: number;
}

interface DuplicateStats {
  nullCount: number;
  duplicateGroups: number;
  duplicateRows: number;
}

function analyzePrimaryKeys(rows: string[][], pkIndex: number, nullSet: Set<string>): DuplicateStats {
  const counts = new Map<string, number>();
  let nullCount = 0;

  for (let i = 0; i < rows.length; i++) {
    const val = rows[i]?.[pkIndex] ?? '';
    if (nullSet.has(val)) {
      nullCount++;
      continue;
    }
    counts.set(val, (counts.get(val) ?? 0) + 1);
  }

  let duplicateGroups = 0;
  let duplicateRows = 0;
  for (const count of counts.values()) {
    if (count > 1) {
      duplicateGroups++;
      duplicateRows += count;
    }
  }

  return { nullCount, duplicateGroups, duplicateRows };
}

function buildValueSet(rows: string[][], colIdx: number, nullSet: Set<string>): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const val = rows[i]?.[colIdx] ?? '';
    if (!nullSet.has(val)) {
      set.add(val);
    }
  }
  return set;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const PURE_NUMERIC_RE = /^\d+$/;

export async function verifyMaskedOutputs(
  config: Omit<MaskingConfig, 'testKeyBytes'>,
  sourceTables: Map<string, ParsedTable>,
  maskedCsvByTable: Map<string, string>,
  maskStatsByTable: Map<string, TableMaskStats>,
  pseudonymizer: SessionPseudonymizer,
  inputDigestsByTable: Map<string, string> = new Map()
): Promise<VerificationResult> {
  const verifyStart = performance.now();
  const integrityFailures: string[] = [];
  const integrityChecksPassed: string[] = [];
  const reviewReasons: string[] = [];
  const reviewWarnings: string[] = [];

  const labelMaps = buildGenericLabelMaps(config, sourceTables);
  const tLabel = (t: string): string => labelMaps.tableLabels.get(t) ?? 'table_unknown';
  const cLabel = (t: string, c: string): string => labelMaps.columnLabels.get(`${t}\0${c}`) ?? 'col_unknown';
  const dLabel = (d: string): string => labelMaps.domainLabels.get(d) ?? 'domain_unknown';
  const rLabel = (r: string): string => labelMaps.relationshipLabels.get(r) ?? 'rel_unknown';

  const nullSet = new Set(config.nullTokens);

  const schemaByName = new Map<string, TableSchema>();
  for (const t of config.schema.tables) {
    schemaByName.set(t.name, t);
  }

  // 1. Independently reparse every generated CSV output
  const maskedTables = new Map<string, IndependentlyParsedCsv>();
  let allReparsed = true;
  for (const schema of config.schema.tables) {
    const csvText = maskedCsvByTable.get(schema.name);
    const tl = tLabel(schema.name);
    if (csvText === undefined) {
      integrityFailures.push(`Missing masked CSV output for ${tl}.`);
      allReparsed = false;
      continue;
    }
    try {
      maskedTables.set(schema.name, independentReparseCsv(csvText, tl));
    } catch (err) {
      integrityFailures.push(
        `Independent reparse failed for ${tl}: ${err instanceof Error ? err.message : String(err)}`
      );
      allReparsed = false;
    }
  }
  if (allReparsed) {
    integrityChecksPassed.push('independent_reparse');
  }

  // 2. Per-table row counts, dropped columns, PK uniqueness, formula-injection check
  const tableReports: TableRowReport[] = [];
  const dupPkGroupsByTable = new Map<string, number>();
  let totalDupPkGroupsAcrossTables = 0;
  let totalUnreviewedFreeTextCols = 0;
  let allRowCountsPreserved = true;
  let anyDroppedColLeaked = false;
  let anyNewDupPk = false;
  let anyFormulaMutatedKey = false;
  let anyUnneutralizedFormulaFail = false;

  for (const schema of config.schema.tables) {
    const src = sourceTables.get(schema.name);
    const msk = maskedTables.get(schema.name);
    const stats = maskStatsByTable.get(schema.name);
    if (!src || !msk || !stats) continue;

    const tl = tLabel(schema.name);
    const rowCountPreserved = src.rows.length === msk.rows.length;
    if (!rowCountPreserved) {
      allRowCountsPreserved = false;
      integrityFailures.push(`Row count mismatch for ${tl}: source=${src.rows.length}, masked=${msk.rows.length}.`);
    }

    const mskHeaderSet = new Set(msk.headers);
    for (const dropped of stats.droppedColumns) {
      if (mskHeaderSet.has(dropped)) {
        anyDroppedColLeaked = true;
        integrityFailures.push(`Dropped column ${tl}.${cLabel(schema.name, dropped)} still appears in masked header.`);
      }
    }

    if (stats.formulaMutatedKeyCells > 0) {
      anyFormulaMutatedKey = true;
      integrityFailures.push(
        `Formula neutralization altered ${stats.formulaMutatedKeyCells} pseudonymized key cell(s) in ${tl}.`
      );
    }

    const srcPkIdx = src.headers.indexOf(schema.primaryKey);
    const mskPkIdx = msk.headers.indexOf(schema.primaryKey);
    const srcPkStats = srcPkIdx >= 0
      ? analyzePrimaryKeys(src.rows, srcPkIdx, nullSet)
      : { nullCount: 0, duplicateGroups: 0, duplicateRows: 0 };
    const mskPkStats = mskPkIdx >= 0
      ? analyzePrimaryKeys(msk.rows, mskPkIdx, nullSet)
      : { nullCount: 0, duplicateGroups: 0, duplicateRows: 0 };

    dupPkGroupsByTable.set(schema.name, srcPkStats.duplicateGroups);
    const newDuplicatePrimaryKeyGroups = Math.max(0, mskPkStats.duplicateGroups - srcPkStats.duplicateGroups);
    if (newDuplicatePrimaryKeyGroups > 0) {
      anyNewDupPk = true;
      integrityFailures.push(`${tl} introduced ${newDuplicatePrimaryKeyGroups} new duplicate primary key group(s).`);
    }

    const duplicatePkAmbiguityDetected = srcPkStats.duplicateGroups > 0;
    if (duplicatePkAmbiguityDetected) {
      totalDupPkGroupsAcrossTables += srcPkStats.duplicateGroups;
      reviewWarnings.push(
        `${tl} has ${srcPkStats.duplicateGroups} pre-existing duplicate primary key group(s) (${srcPkStats.duplicateRows} rows), creating join ambiguity.`
      );
    }

    if (srcPkStats.nullCount !== mskPkStats.nullCount) {
      integrityFailures.push(
        `${tl} changed null/empty PK count: source=${srcPkStats.nullCount}, masked=${mskPkStats.nullCount}.`
      );
    }
    if (srcPkStats.nullCount > 0) {
      reviewWarnings.push(`${tl} contains ${srcPkStats.nullCount} null/empty primary key row(s).`);
    }

    const unreviewedFreeTextColumnLabels = stats.unreviewedFreeTextColumns.map((c) => cLabel(schema.name, c));
    if (unreviewedFreeTextColumnLabels.length > 0) {
      totalUnreviewedFreeTextCols += unreviewedFreeTextColumnLabels.length;
      reviewReasons.push(
        `${tl} retains unreviewed column(s): ${unreviewedFreeTextColumnLabels.join(', ')}.`
      );
    }

    let remainingFormulaLikeCells = 0;
    if (config.formulaGuard !== 'off') {
      // Defense-in-depth: also verify output CSV headers contain no formula triggers
      for (let c = 0; c < msk.headers.length; c++) {
        if (isFormulaLikeValue(msk.headers[c]!, false)) {
          remainingFormulaLikeCells++;
        }
      }
      for (let r = 0; r < msk.rows.length; r++) {
        const row = msk.rows[r]!;
        for (let c = 0; c < row.length; c++) {
          if (isFormulaLikeValue(row[c]!, config.allowSignedNumericLiterals)) {
            remainingFormulaLikeCells++;
          }
        }
      }
      if (config.formulaGuard === 'prefix_apostrophe' || config.formulaGuard === 'redact') {
        if (remainingFormulaLikeCells > 0) {
          anyUnneutralizedFormulaFail = true;
          integrityFailures.push(
            `${tl} still has ${remainingFormulaLikeCells} formula-like cell(s) after "${config.formulaGuard}" guard.`
          );
        }
      } else if (remainingFormulaLikeCells > 0) {
        reviewWarnings.push(
          `${tl} contains ${remainingFormulaLikeCells} unneutralized formula-like cell(s) (mode=flag_only).`
        );
      }
    }

    tableReports.push({
      tableLabel: tl,
      sourceRows: src.rows.length,
      maskedRows: msk.rows.length,
      rowCountPreserved,
      sourceColumns: src.headers.length,
      maskedColumns: msk.headers.length,
      droppedColumnLabels: stats.droppedColumns.map((c) => cLabel(schema.name, c)),
      redactedColumnLabels: stats.redactedColumns.map((c) => cLabel(schema.name, c)),
      pseudonymizedColumnLabels: stats.pseudonymizedColumns.map((c) => cLabel(schema.name, c)),
      retainedColumnLabels: stats.retainedColumns.map((c) => cLabel(schema.name, c)),
      unreviewedFreeTextColumnLabels,
      sourceNullPrimaryKeys: srcPkStats.nullCount,
      maskedNullPrimaryKeys: mskPkStats.nullCount,
      sourceDuplicatePrimaryKeyGroups: srcPkStats.duplicateGroups,
      sourceDuplicatePrimaryKeyRows: srcPkStats.duplicateRows,
      maskedDuplicatePrimaryKeyGroups: mskPkStats.duplicateGroups,
      maskedDuplicatePrimaryKeyRows: mskPkStats.duplicateRows,
      newDuplicatePrimaryKeyGroups,
      duplicatePkAmbiguityDetected,
      formulaMutatedKeyCells: stats.formulaMutatedKeyCells,
      sourceFormulaLikeCells: stats.sourceFormulaLikeCells,
      neutralizedFormulaCells: stats.neutralizedFormulaCells,
      remainingFormulaLikeCells,
      hadBom: src.hadBom,
      lineEnding: src.lineEnding,
      multilineFields: src.multilineFieldsCount,
    });
  }

  if (allRowCountsPreserved) integrityChecksPassed.push('row_counts_preserved');
  if (!anyDroppedColLeaked) integrityChecksPassed.push('dropped_columns_absent');
  if (!anyNewDupPk) integrityChecksPassed.push('no_new_duplicate_primary_keys');
  if (!anyFormulaMutatedKey) integrityChecksPassed.push('formula_guard_preserved_key_semantics');
  if (!anyUnneutralizedFormulaFail) integrityChecksPassed.push('formula_guard_post_check');

  // 3. Relationship / Foreign-Key integrity verification
  const relationshipReports: RelationshipReport[] = [];
  let anyBrokenRel = false;
  let anyMergedOrphan = false;

  for (const rel of config.schema.relationships) {
    const srcFrom = sourceTables.get(rel.fromTable);
    const srcTo = sourceTables.get(rel.toTable);
    const mskFrom = maskedTables.get(rel.fromTable);
    const mskTo = maskedTables.get(rel.toTable);
    if (!srcFrom || !srcTo || !mskFrom || !mskTo) continue;

    const rl = rLabel(rel.name);
    const srcFromIdx = srcFrom.headers.indexOf(rel.fromColumn);
    const srcToIdx = srcTo.headers.indexOf(rel.toColumn);
    const mskFromIdx = mskFrom.headers.indexOf(rel.fromColumn);
    const mskToIdx = mskTo.headers.indexOf(rel.toColumn);

    const srcTargetSet = buildValueSet(srcTo.rows, srcToIdx, nullSet);
    const mskTargetSet = buildValueSet(mskTo.rows, mskToIdx, nullSet);

    let nullOrEmptyFksSource = 0;
    let nullOrEmptyFksMasked = 0;
    let matchedReferencesSource = 0;
    let matchedReferencesMasked = 0;
    let preExistingUnmatchedSource = 0;
    let unmatchedMasked = 0;
    let newBrokenRelationships = 0;
    let falselyMergedOrphans = 0;

    const rowCount = Math.min(srcFrom.rows.length, mskFrom.rows.length);
    for (let r = 0; r < rowCount; r++) {
      const sFk = srcFrom.rows[r]?.[srcFromIdx] ?? '';
      const mFk = mskFrom.rows[r]?.[mskFromIdx] ?? '';

      const sNull = nullSet.has(sFk);
      const mNull = nullSet.has(mFk);
      if (sNull) nullOrEmptyFksSource++;
      if (mNull) nullOrEmptyFksMasked++;

      if (sNull && mNull) continue;
      if (sNull !== mNull) {
        newBrokenRelationships++;
        continue;
      }

      const sMatched = srcTargetSet.has(sFk);
      const mMatched = mskTargetSet.has(mFk);

      if (sMatched) {
        matchedReferencesSource++;
        if (mMatched) {
          matchedReferencesMasked++;
        } else {
          newBrokenRelationships++;
        }
      } else {
        preExistingUnmatchedSource++;
        if (mMatched) {
          falselyMergedOrphans++;
        } else {
          unmatchedMasked++;
        }
      }
    }

    const allOriginallyMatchedPreserved = newBrokenRelationships === 0;
    if (newBrokenRelationships > 0) {
      anyBrokenRel = true;
      integrityFailures.push(`${rl} introduced ${newBrokenRelationships} new broken foreign-key reference(s).`);
    }
    if (falselyMergedOrphans > 0) {
      anyMergedOrphan = true;
      integrityFailures.push(`${rl} falsely merged ${falselyMergedOrphans} pre-existing orphan reference(s).`);
    }
    if (preExistingUnmatchedSource > 0) {
      reviewWarnings.push(`${rl} has ${preExistingUnmatchedSource} pre-existing orphan foreign-key reference(s) (preserved as unmatched).`);
    }

    relationshipReports.push({
      relationshipLabel: rl,
      fromTableLabel: tLabel(rel.fromTable),
      fromColumnLabel: cLabel(rel.fromTable, rel.fromColumn),
      toTableLabel: tLabel(rel.toTable),
      toColumnLabel: cLabel(rel.toTable, rel.toColumn),
      domainLabel: dLabel(rel.domain),
      totalRows: rowCount,
      nullOrEmptyFksSource,
      nullOrEmptyFksMasked,
      matchedReferencesSource,
      matchedReferencesMasked,
      preExistingUnmatchedSource,
      unmatchedMasked,
      newBrokenRelationships,
      falselyMergedOrphans,
      targetDuplicatePrimaryKeyGroups: dupPkGroupsByTable.get(rel.toTable) ?? 0,
      allOriginallyMatchedPreserved,
    });
  }

  if (!anyBrokenRel) integrityChecksPassed.push('relationships_preserved');
  if (!anyMergedOrphan) integrityChecksPassed.push('no_falsely_merged_orphans');

  // 4. Cross-domain isolation check
  const domainNames = pseudonymizer.getDomainNames();
  const domainIsolation: DomainIsolationReport[] = [];
  let allDomainsIsolated = true;

  for (let i = 0; i < domainNames.length; i++) {
    for (let j = i + 1; j < domainNames.length; j++) {
      const domainA = domainNames[i]!;
      const domainB = domainNames[j]!;
      const fwdA = pseudonymizer.getForwardMap(domainA);
      const fwdB = pseudonymizer.getForwardMap(domainB);
      const maskedB = pseudonymizer.getMaskedValuesForDomain(domainB);

      let sharedSourceValuesCount = 0;
      let overlappingMaskedValuesCount = 0;
      const [smaller, larger] = fwdA.size <= fwdB.size ? [fwdA, fwdB] : [fwdB, fwdA];
      for (const srcVal of smaller.keys()) {
        if (larger.has(srcVal)) sharedSourceValuesCount++;
      }
      if (sharedSourceValuesCount > 0) {
        for (const maskedVal of fwdA.values()) {
          if (maskedB.has(maskedVal)) overlappingMaskedValuesCount++;
        }
        const isolated = overlappingMaskedValuesCount === 0;
        if (!isolated) {
          allDomainsIsolated = false;
          integrityFailures.push(
            `Domain isolation violated between ${dLabel(domainA)} and ${dLabel(domainB)}: ${overlappingMaskedValuesCount} overlapping masked output(s).`
          );
        }
        domainIsolation.push({
          domainALabel: dLabel(domainA),
          domainBLabel: dLabel(domainB),
          sharedSourceValuesCount,
          overlappingMaskedValuesCount,
          isolated,
        });
      }
    }
  }
  if (allDomainsIsolated) integrityChecksPassed.push('cross_domain_isolation');

  const independentVerifyMs = performance.now() - verifyStart;

  // 5. Residual source identifier scan (confirmed vs heuristic/ambiguous) using Aho-Corasick
  const residualStart = performance.now();
  const minSubLen = config.residualSubstringMinLength;
  const maxNumAmbLen = config.residualNumericAmbiguousMaxLength;

  const sourceIdToDomain = new Map<string, string>();
  const matcher = new ResidualMatcher();

  for (const domain of domainNames) {
    for (const srcVal of pseudonymizer.getSourceValuesForDomain(domain)) {
      if (nullSet.has(srcVal)) continue;
      if (!sourceIdToDomain.has(srcVal)) {
        sourceIdToDomain.set(srcVal, domain);
        if (srcVal.length >= minSubLen) {
          const isAmbiguousNumeric = srcVal.length <= maxNumAmbLen && PURE_NUMERIC_RE.test(srcVal);
          matcher.addPattern(srcVal, domain, isAmbiguousNumeric);
        }
      }
    }
  }
  matcher.build();

  let scannedCells = 0;
  let exactInIdColumns = 0;
  let exactInOtherColumns = 0;
  let concatenatedInOtherColumns = 0;
  let numericInOtherColumns = 0;
  const confirmedByTableCol: Record<string, number> = {};
  const ambiguousByTableCol: Record<string, number> = {};
  const samples: ResidualMatchSample[] = [];

  const recordMatch = (
    table: string,
    column: string,
    domain: string,
    confidence: ResidualConfidence,
    matchType: ResidualMatchType,
    rowIndex: number,
    matchedTokenLength: number,
    cellLength: number
  ): void => {
    const tl = tLabel(table);
    const cl = cLabel(table, column);
    const key = `${tl}.${cl}`;
    if (confidence === 'confirmed') {
      confirmedByTableCol[key] = (confirmedByTableCol[key] ?? 0) + 1;
    } else {
      ambiguousByTableCol[key] = (ambiguousByTableCol[key] ?? 0) + 1;
    }
    if (samples.length < config.maxReportSamples) {
      samples.push({
        tableLabel: tl,
        columnLabel: cl,
        domainLabel: dLabel(domain),
        confidence,
        matchType,
        rowIndex,
        matchedTokenLength,
        cellLength,
      });
    }
  };

  for (const schema of config.schema.tables) {
    const msk = maskedTables.get(schema.name);
    if (!msk) continue;

    for (let c = 0; c < msk.headers.length; c++) {
      const colName = msk.headers[c]!;
      const action = schema.columns[colName];
      const isPseudoCol = action?.kind === 'pseudonymize';

      for (let r = 0; r < msk.rows.length; r++) {
        const val = msk.rows[r]?.[c] ?? '';
        scannedCells++;
        if (val.length === 0 || nullSet.has(val)) continue;

        const exactDomain = sourceIdToDomain.get(val);
        if (exactDomain !== undefined) {
          if (isPseudoCol) {
            exactInIdColumns++;
            recordMatch(schema.name, colName, exactDomain, 'confirmed', 'exact_id_column', r, val.length, val.length);
          } else {
            exactInOtherColumns++;
            recordMatch(schema.name, colName, exactDomain, 'confirmed', 'exact_other_column', r, val.length, val.length);
          }
          continue;
        }

        if (!isPseudoCol && val.length >= minSubLen && matcher.patternCount > 0) {
          const hit = matcher.scanBest(val);
          if (hit !== null) {
            if (hit.isAmbiguousNumeric) {
              numericInOtherColumns++;
              recordMatch(
                schema.name,
                colName,
                hit.domain,
                'heuristic_ambiguous',
                'numeric_ambiguous_other_column',
                r,
                hit.length,
                val.length
              );
            } else {
              concatenatedInOtherColumns++;
              recordMatch(
                schema.name,
                colName,
                hit.domain,
                'confirmed',
                'concatenated_other_column',
                r,
                hit.length,
                val.length
              );
            }
          }
        }
      }
    }
  }

  if (exactInIdColumns > 0) {
    integrityFailures.push(
      `Detected ${exactInIdColumns} exact residual source identifier(s) inside pseudonymized column(s).`
    );
  } else {
    integrityChecksPassed.push('no_exact_residuals_in_id_columns');
  }

  const confirmedTotal = exactInIdColumns + exactInOtherColumns + concatenatedInOtherColumns;
  const ambiguousTotal = numericInOtherColumns;
  const blockedByConfirmedResiduals = confirmedTotal > 0;

  if (blockedByConfirmedResiduals) {
    reviewReasons.push(
      `Export hard-blocked: ${confirmedTotal} confirmed residual source identifier(s) remain in output (exactId=${exactInIdColumns}, exactOther=${exactInOtherColumns}, concatenatedOther=${concatenatedInOtherColumns}). Drop or redact leaking column(s) and re-run.`
    );
  }
  if (ambiguousTotal > 0) {
    reviewWarnings.push(
      `Detected ${ambiguousTotal} heuristic/ambiguous short-numeric match(es) (digits length <= ${maxNumAmbLen}) in non-ID column(s); review before acknowledging.`
    );
  }

  const residualScanMs = performance.now() - residualStart;

  // 6. Compute deterministic runFingerprint binding ALL material inputs, rules, and config
  //    (kept strictly local-only and excluded from shareable VerificationReport).
  const fingerprintPayload = JSON.stringify({
    v: 'JOINMASK-FP-V2',
    inputDigests: [...config.schema.tables]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        tableLabel: tLabel(t.name),
        digest: inputDigestsByTable.get(t.name) ?? 'unprovided',
        primaryKeyLabel: cLabel(t.name, t.primaryKey),
      })),
    relationships: [...config.schema.relationships]
      .sort((a, b) =>
        `${a.fromTable}.${a.fromColumn}->${a.toTable}.${a.toColumn}`.localeCompare(
          `${b.fromTable}.${b.fromColumn}->${b.toTable}.${b.toColumn}`
        )
      )
      .map((r) => ({
        fromTable: tLabel(r.fromTable),
        fromCol: cLabel(r.fromTable, r.fromColumn),
        toTable: tLabel(r.toTable),
        toCol: cLabel(r.toTable, r.toColumn),
        domain: r.domain,
      })),
    rules: [...config.schema.tables]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        tableLabel: tLabel(t.name),
        columns: Object.keys(t.columns)
          .sort((a, b) => a.localeCompare(b))
          .map((col) => {
            const act = Object.prototype.hasOwnProperty.call(t.columns, col) ? t.columns[col]! : null;
            if (!act) return [cLabel(t.name, col), 'missing'];
            if (act.kind === 'pseudonymize') {
              const effPrefix =
                act.prefix ?? `${act.domain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'id'}_`;
              return [cLabel(t.name, col), act.kind, act.domain, effPrefix];
            }
            if (act.kind === 'redact') {
              return [cLabel(t.name, col), act.kind, act.replacement ?? '[REDACTED]'];
            }
            if (act.kind === 'retain') {
              return [cLabel(t.name, col), act.kind, Boolean(act.freeText), act.reviewed === true];
            }
            return [cLabel(t.name, col), act.kind];
          }),
      })),
    cryptoConfig: {
      digestHexLength: config.digestHexLength,
      maxCollisionAttempts: config.maxCollisionAttempts,
    },
    formulaConfig: {
      formulaGuard: config.formulaGuard,
      allowSignedNumericLiterals: config.allowSignedNumericLiterals,
    },
    residualConfig: {
      residualSubstringMinLength: config.residualSubstringMinLength,
      residualNumericAmbiguousMaxLength: config.residualNumericAmbiguousMaxLength,
    },
    strictCsv: config.strictCsv,
    nullTokensHash: await sha256Hex(JSON.stringify([...config.nullTokens].sort())),
    verificationSummary: {
      integrityFailuresCount: integrityFailures.length,
      totalDupPkGroupsAcrossTables,
      totalUnreviewedFreeTextCols,
      confirmedTotal,
      ambiguousTotal,
    },
  });
  const runFingerprint = await sha256Hex(fingerprintPayload);

  // 7. Separate, fingerprint-bound acknowledgments (cannot bypass confirmed residuals or stale hashes)
  const required: Record<AcknowledgmentScope, boolean> = {
    duplicatePrimaryKeys: totalDupPkGroupsAcrossTables > 0,
    unreviewedRetainedFreeText: totalUnreviewedFreeTextCols > 0,
    ambiguousResiduals: ambiguousTotal > 0,
  };

  const anyAckAttempted =
    config.acknowledgments.duplicatePrimaryKeys ||
    config.acknowledgments.unreviewedRetainedFreeText ||
    config.acknowledgments.ambiguousResiduals ||
    Boolean(config.acknowledgments.boundRunFingerprint);

  const fingerprintMatches =
    config.acknowledgments.boundRunFingerprint !== undefined &&
    config.acknowledgments.boundRunFingerprint === runFingerprint;

  const staleAcknowledgmentRejected = anyAckAttempted && !fingerprintMatches;
  if (staleAcknowledgmentRejected) {
    reviewReasons.push(
      'Prior acknowledgment rejected as stale or unbound because input data, rules, or verification results changed (or fingerprint missing). Re-review and re-acknowledge current run.'
    );
  }

  const fulfilled: Record<AcknowledgmentScope, boolean> = {
    duplicatePrimaryKeys: required.duplicatePrimaryKeys && fingerprintMatches && config.acknowledgments.duplicatePrimaryKeys,
    unreviewedRetainedFreeText:
      required.unreviewedRetainedFreeText && fingerprintMatches && config.acknowledgments.unreviewedRetainedFreeText,
    ambiguousResiduals: required.ambiguousResiduals && fingerprintMatches && config.acknowledgments.ambiguousResiduals,
  };

  const pendingAcknowledgments: AcknowledgmentScope[] = [];
  if (required.duplicatePrimaryKeys && !fulfilled.duplicatePrimaryKeys) pendingAcknowledgments.push('duplicatePrimaryKeys');
  if (required.unreviewedRetainedFreeText && !fulfilled.unreviewedRetainedFreeText) pendingAcknowledgments.push('unreviewedRetainedFreeText');
  if (required.ambiguousResiduals && !fulfilled.ambiguousResiduals) pendingAcknowledgments.push('ambiguousResiduals');

  // Strict invariant: requiresAcknowledgment is true ONLY when at least one ack is still pending.
  const requiresAcknowledgment = pendingAcknowledgments.length > 0;

  if (requiresAcknowledgment) {
    reviewReasons.push(
      `Export blocked pending explicit acknowledgment bound to current run for: ${pendingAcknowledgments.join(', ')}.`
    );
  }

  const integrity: IntegrityReport = {
    status: integrityFailures.length === 0 ? 'PASS' : 'FAIL',
    checksPassed: integrityChecksPassed,
    failures: integrityFailures,
  };

  const anyRequiredExists =
    required.duplicatePrimaryKeys || required.unreviewedRetainedFreeText || required.ambiguousResiduals;

  let reviewStatus: MaskingReviewReport['status'] = 'CLEAR';
  if (blockedByConfirmedResiduals || requiresAcknowledgment || staleAcknowledgmentRejected) {
    reviewStatus = 'BLOCKED';
  } else if (anyRequiredExists || reviewWarnings.length > 0) {
    reviewStatus = 'REVIEW_REQUIRED';
  }

  const maskingReview: MaskingReviewReport = {
    status: reviewStatus,
    requiresAcknowledgment,
    blockedByConfirmedResiduals,
    staleAcknowledgmentRejected,
    approvalBindingRequired: anyRequiredExists,
    required,
    fulfilled,
    pendingAcknowledgments,
    reasons: reviewReasons,
    warnings: reviewWarnings,
  };

  const exportAllowed =
    integrity.status === 'PASS' &&
    !blockedByConfirmedResiduals &&
    !requiresAcknowledgment &&
    !staleAcknowledgmentRejected &&
    reviewStatus !== 'BLOCKED';

  return {
    integrity,
    maskingReview,
    runFingerprint,
    exportAllowed,
    labelMaps,
    tables: tableReports,
    relationships: relationshipReports,
    domainIsolation,
    residuals: {
      scannedTables: maskedTables.size,
      scannedCells,
      confirmed: {
        exactInIdColumns,
        exactInOtherColumns,
        concatenatedInOtherColumns,
        total: confirmedTotal,
        byTableColumn: confirmedByTableCol,
      },
      heuristicAmbiguous: {
        numericInOtherColumns,
        total: ambiguousTotal,
        byTableColumn: ambiguousByTableCol,
      },
      substringMinLength: minSubLen,
      numericAmbiguousMaxLength: maxNumAmbLen,
      ahoCorasickPatternCount: matcher.patternCount,
      samples,
      notes: [
        'Confirmed residual matches hard-block export regardless of acknowledgments.',
        'Heuristic/ambiguous matches isolate purely numeric source identifiers with length <= numericAmbiguousMaxLength inside non-ID free text.',
        'Shareable report metadata uses generic labels (table_N, col_N, domain_N, rel_N) and omits raw identifiers, user table/column names, null marker strings, and cell text.',
        'Residual scanning detects declared source identifiers only; it cannot guarantee anonymity or detect quasi-identifiers.',
      ],
    },
    independentVerifyMs,
    residualScanMs,
  };
}
