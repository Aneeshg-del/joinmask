export type ColumnAction =
  | { kind: 'pseudonymize'; domain: string; prefix?: string }
  | { kind: 'redact'; replacement?: string }
  | { kind: 'drop' }
  | { kind: 'retain'; freeText?: boolean; reviewed?: boolean };

export type FormulaGuardMode = 'prefix_apostrophe' | 'redact' | 'flag_only' | 'off';

export interface TableSchema {
  name: string;
  fileName: string;
  primaryKey: string;
  columns: Record<string, ColumnAction>;
}

export interface RelationshipDecl {
  name: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  domain: string;
}

export interface ParserLimits {
  maxFileSizeBytes: number;
  maxTotalBytes: number;
  maxRowsPerTable: number;
  maxTotalRows: number;
  maxColumns: number;
  maxFieldLength: number;
  maxLineNumberReport: number;
}

export type AcknowledgmentScope =
  | 'duplicatePrimaryKeys'
  | 'unreviewedRetainedFreeText'
  | 'ambiguousResiduals';

export interface AcknowledgmentInput {
  duplicatePrimaryKeys: boolean;
  unreviewedRetainedFreeText: boolean;
  ambiguousResiduals: boolean;
  /**
   * Must match the exact SHA-256 `runFingerprint` computed over the current input digests,
   * rules/config, and verification summary. Any change invalidates prior approval.
   */
  boundRunFingerprint?: string;
}

export interface MaskingConfig {
  schema: {
    tables: TableSchema[];
    relationships: RelationshipDecl[];
  };
  limits: ParserLimits;
  /**
   * Explicit list of exact strings treated as null/empty in key columns and preserved verbatim.
   * Defaults to [''] only so literal identifiers like "NA" or "NULL" are NOT silently treated as nulls.
   */
  nullTokens: string[];
  /** Number of lowercase hex characters taken from HMAC-SHA256 digest (1..64). Default: 32 (128 bits). */
  digestHexLength: number;
  /** Maximum collision rehash attempts before throwing CollisionExhaustionError. */
  maxCollisionAttempts: number;
  /** Formula injection mitigation policy applied to output CSV cells. */
  formulaGuard: FormulaGuardMode;
  /** When true, numeric literals like -42.50 are NOT flagged/prefixed as formulas. */
  allowSignedNumericLiterals: boolean;
  /** Minimum identifier length for substring/concatenated residual matching in free-text columns. */
  residualSubstringMinLength: number;
  /** Purely numeric identifiers up to this length in free text are classified as heuristic/ambiguous. */
  residualNumericAmbiguousMaxLength: number;
  /** Separate, fingerprint-bound acknowledgments for reviewable risks (never bypasses confirmed residuals). */
  acknowledgments: AcknowledgmentInput;
  /** Cap on sample items included in verification report (keeps reports small). */
  maxReportSamples: number;
  /** Strict CSV mode: reject duplicate headers, mismatched column counts, and malformed quotes. */
  strictCsv: boolean;
  /** Optional explicit test-only key bytes; never set in production/browser runs. */
  testKeyBytes?: Uint8Array;
}

export interface ParsedTable {
  name: string;
  headers: string[];
  rows: string[][];
  byteLength: number;
  hadBom: boolean;
  lineEnding: 'CRLF' | 'LF' | 'MIXED' | 'NONE';
  quotedFieldsCount: number;
  multilineFieldsCount: number;
  maxFieldLengthSeen: number;
}

export interface CollisionEvent {
  /** Generic domain label (never raw identifier or sensitive domain name). */
  domainLabel: string;
  attempts: number;
  /** Redacted marker — never exposes raw source identifier. */
  resolution: 'rehashed_with_counter';
}

export interface TableRowReport {
  /** Generic shareable label (e.g. table_1) — avoids exposing user-supplied sensitive table names. */
  tableLabel: string;
  sourceRows: number;
  maskedRows: number;
  rowCountPreserved: boolean;
  sourceColumns: number;
  maskedColumns: number;
  droppedColumnLabels: string[];
  redactedColumnLabels: string[];
  pseudonymizedColumnLabels: string[];
  retainedColumnLabels: string[];
  unreviewedFreeTextColumnLabels: string[];
  sourceNullPrimaryKeys: number;
  maskedNullPrimaryKeys: number;
  sourceDuplicatePrimaryKeyGroups: number;
  sourceDuplicatePrimaryKeyRows: number;
  maskedDuplicatePrimaryKeyGroups: number;
  maskedDuplicatePrimaryKeyRows: number;
  newDuplicatePrimaryKeyGroups: number;
  duplicatePkAmbiguityDetected: boolean;
  formulaMutatedKeyCells: number;
  sourceFormulaLikeCells: number;
  neutralizedFormulaCells: number;
  remainingFormulaLikeCells: number;
  hadBom: boolean;
  lineEnding: string;
  multilineFields: number;
}

export interface RelationshipReport {
  /** Generic shareable label (e.g. rel_1). */
  relationshipLabel: string;
  fromTableLabel: string;
  fromColumnLabel: string;
  toTableLabel: string;
  toColumnLabel: string;
  domainLabel: string;
  totalRows: number;
  nullOrEmptyFksSource: number;
  nullOrEmptyFksMasked: number;
  matchedReferencesSource: number;
  matchedReferencesMasked: number;
  preExistingUnmatchedSource: number;
  unmatchedMasked: number;
  newBrokenRelationships: number;
  falselyMergedOrphans: number;
  targetDuplicatePrimaryKeyGroups: number;
  allOriginallyMatchedPreserved: boolean;
}

export type ResidualConfidence = 'confirmed' | 'heuristic_ambiguous';

export type ResidualMatchType =
  | 'exact_id_column'
  | 'exact_other_column'
  | 'concatenated_other_column'
  | 'token_other_column'
  | 'numeric_ambiguous_other_column';

export interface ResidualMatchSample {
  tableLabel: string;
  columnLabel: string;
  domainLabel: string;
  confidence: ResidualConfidence;
  matchType: ResidualMatchType;
  rowIndex: number;
  /** Length metadata only — original source identifier and cell text are NEVER exposed in reports. */
  matchedTokenLength: number;
  cellLength: number;
}

export interface ResidualReport {
  scannedTables: number;
  scannedCells: number;
  confirmed: {
    exactInIdColumns: number;
    exactInOtherColumns: number;
    concatenatedInOtherColumns: number;
    total: number;
    byTableColumn: Record<string, number>;
  };
  heuristicAmbiguous: {
    numericInOtherColumns: number;
    total: number;
    byTableColumn: Record<string, number>;
  };
  substringMinLength: number;
  numericAmbiguousMaxLength: number;
  ahoCorasickPatternCount: number;
  samples: ResidualMatchSample[];
  notes: string[];
}

export interface DomainIsolationReport {
  domainALabel: string;
  domainBLabel: string;
  sharedSourceValuesCount: number;
  overlappingMaskedValuesCount: number;
  isolated: boolean;
}

export interface CollisionReport {
  totalCollisionsResolved: number;
  totalUnresolvedCollisions: number;
  maxAttemptsSeen: number;
  byDomainLabel: Record<string, number>;
  samples: CollisionEvent[];
}

export interface CryptoInfo {
  algorithm: 'HMAC-SHA256';
  keyMode: 'ephemeral_non_extractable_session_key' | 'explicit_test_key';
  digestHexLength: number;
  effectiveBits: number;
  domainSeparation: 'length_prefixed_utf8_v1';
  uniqueIdentifiersProcessed: number;
  hmacInvocations: number;
  cacheHits: number;
}

export interface IntegrityReport {
  status: 'PASS' | 'FAIL';
  checksPassed: string[];
  failures: string[];
}

export interface MaskingReviewReport {
  status: 'CLEAR' | 'REVIEW_REQUIRED' | 'BLOCKED';
  /** True ONLY when at least one required acknowledgment is still pending or stale. */
  requiresAcknowledgment: boolean;
  /** True when confirmed source identifiers remain in exported content (hard blocker). */
  blockedByConfirmedResiduals: boolean;
  /** True when acknowledgments were provided with a missing or mismatched runFingerprint. */
  staleAcknowledgmentRejected: boolean;
  /** Indicates whether an explicit approval fingerprint is bound locally (raw hash excluded from shareable report). */
  approvalBindingRequired: boolean;
  required: Record<AcknowledgmentScope, boolean>;
  fulfilled: Record<AcknowledgmentScope, boolean>;
  pendingAcknowledgments: AcknowledgmentScope[];
  reasons: string[];
  warnings: string[];
}

/**
 * Local-only approval binding returned outside the shareable VerificationReport
 * so input-derived SHA-256 fingerprints are excluded from shareable reports by default.
 */
export interface LocalApprovalBinding {
  runFingerprint: string;
}

export interface TimingBreakdownMs {
  total: number;
  validateAndRead: number;
  parse: number;
  maskAndPseudonymize: number;
  serialize: number;
  independentVerify: number;
  residualScan: number;
}

export interface MemorySnapshot {
  source: string;
  available: boolean;
  usedJSHeapBytes: number | null;
  totalJSHeapBytes: number | null;
  jsHeapLimitBytes: number | null;
  note: string;
}

export interface VerificationReport {
  /** Report metadata is redacted to generic labels so shareable reports avoid exposing user values. */
  reportRedaction: 'generic_labels_v1';
  /** Separate structural/relational integrity outcome — NEVER equates to safe disclosure. */
  integrity: IntegrityReport;
  /** Separate masking/privacy review outcome — gates export on confirmed residuals and bound acks. */
  maskingReview: MaskingReviewReport;
  /**
   * True ONLY when integrity passes, confirmed residuals == 0, AND zero required acknowledgments
   * remain pending/stale.
   */
  exportAllowed: boolean;
  /** Summarizes configured null markers without echoing user-supplied sentinel strings. */
  nullTokenConfigSummary: {
    count: number;
    includesEmptyString: boolean;
    customTokenCount: number;
  };
  /** Generic export labels emitted in shareable report (never exposes original paths/names). */
  exportedFileLabels: string[];
  tables: TableRowReport[];
  relationships: RelationshipReport[];
  domainIsolation: DomainIsolationReport[];
  collisions: CollisionReport;
  residuals: ResidualReport;
  crypto: CryptoInfo;
  timingMs: TimingBreakdownMs;
  memoryBefore: MemorySnapshot;
  memoryAfter: MemorySnapshot;
  totalSourceRows: number;
  totalMaskedRows: number;
  totalSourceBytes: number;
  totalMaskedBytes: number;
  disclaimers: string[];
}

export interface MaskedTableOutput {
  name: string;
  fileName: string;
  csvText: string;
  byteLength: number;
  rowCount: number;
}

export interface PipelineResult {
  /** Empty whenever report.exportAllowed is false (fail-closed). */
  outputs: MaskedTableOutput[];
  /** Shareable generic-label report — excludes input-derived approval fingerprints by default. */
  report: VerificationReport;
  /** Local-only in-memory binding for the current session's acknowledgment step. */
  approvalBinding: LocalApprovalBinding;
}

export interface WorkerInputFile {
  tableName: string;
  fileName: string;
  mimeType: string;
  buffer: ArrayBuffer;
}

export type WorkerRequest = {
  type: 'run';
  runId: number;
  files: WorkerInputFile[];
  config: Omit<MaskingConfig, 'testKeyBytes'>;
};

export type WorkerProgress = {
  type: 'progress';
  runId: number;
  stage: string;
  detail: string;
  percent: number;
};

export type WorkerResponse =
  | WorkerProgress
  | {
      type: 'result';
      runId: number;
      /** Empty whenever report.exportAllowed is false (fail-closed at worker boundary). */
      outputs: Array<{
        name: string;
        fileName: string;
        buffer: ArrayBuffer;
        byteLength: number;
        rowCount: number;
      }>;
      report: VerificationReport;
      approvalBinding: LocalApprovalBinding;
    }
  | {
      type: 'error';
      runId: number;
      errorName: string;
      message: string;
    };
