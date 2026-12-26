import type {
  ColumnAction,
  FormulaGuardMode,
  LocalApprovalBinding,
  MaskingConfig,
  ParsedTable,
  VerificationReport,
} from '../types';
import type { ManagedRelationship, RelationshipSuggestion } from '../engine/relationships';

export type WorkspaceId = 'import' | 'relationships' | 'masking' | 'verify' | 'export';

export interface LoadedTableEntry {
  tableName: string;
  originalDisplayName: string; // Kept strictly in memory for UI; never sent into shareable reports
  mimeType: string;
  bytes: Uint8Array;
  parsed: ParsedTable;
}

export interface OutputBlobEntry {
  name: string;
  fileName: string;
  byteLength: number;
  rowCount: number;
  url: string;
}

export interface StudioState {
  theme: 'dark' | 'light';
  activeWorkspace: WorkspaceId;
  tables: LoadedTableEntry[];
  primaryKeys: Record<string, string>;
  columns: Record<string, Record<string, ColumnAction>>;
  relationships: ManagedRelationship[];
  dismissedSuggestionIds: Set<string>;
  suggestions: RelationshipSuggestion[];
  selectedEdgeId: string | null;
  activeMaskTable: string | null;

  // Global security settings
  digestHexLength: number;
  formulaGuard: FormulaGuardMode;
  extraNullTokensInput: string;
  allowSignedNumericLiterals: boolean;

  // Separate, fingerprint-bound acknowledgments
  ackDuplicatePrimaryKeys: boolean;
  ackUnreviewedRetainedFreeText: boolean;
  ackAmbiguousResiduals: boolean;
  localApprovalBinding: LocalApprovalBinding | null;

  // Monotonic generation/session counters preserved across resets
  sessionId: number;
  importGeneration: number;
  previewGeneration: number;

  // Worker execution & stale-result prevention
  runCounter: number;
  activeRunId: number | null;
  activeWorker: Worker | null;
  running: boolean;
  progressPercent: number;
  progressStage: string;
  progressDetail: string;
  statusMessage: string;
  errorMessage: string | null;
  importError: string | null;
  relationshipError: string | null;

  // Results & managed Blob URLs
  report: VerificationReport | null;
  reportBlobUrl: string | null;
  reportBlobJson: string | null;
  outputs: OutputBlobEntry[];
  lastRunIdAccepted: number | null;
  cancelledCount: number;
  staleResultsIgnored: number;

  // Preview cache (bounded to 8 rows, never exported, raw dropped/tooltip values hidden by default)
  showRawPreview: boolean;
  previewTableHash: string | null;
  previewPseudoMap: Record<string, string>;
}

export function createInitialState(): StudioState {
  return {
    theme: 'dark',
    activeWorkspace: 'import',
    tables: [],
    primaryKeys: Object.create(null) as Record<string, string>,
    columns: Object.create(null) as Record<string, Record<string, ColumnAction>>,
    relationships: [],
    dismissedSuggestionIds: new Set(),
    suggestions: [],
    selectedEdgeId: null,
    activeMaskTable: null,
    digestHexLength: 32,
    formulaGuard: 'prefix_apostrophe',
    extraNullTokensInput: '',
    allowSignedNumericLiterals: true,
    ackDuplicatePrimaryKeys: false,
    ackUnreviewedRetainedFreeText: false,
    ackAmbiguousResiduals: false,
    localApprovalBinding: null,
    sessionId: 1,
    importGeneration: 0,
    previewGeneration: 0,
    runCounter: 0,
    activeRunId: null,
    activeWorker: null,
    running: false,
    progressPercent: 0,
    progressStage: '',
    progressDetail: '',
    statusMessage: 'Load CSV files or the synthetic sample dataset to begin.',
    errorMessage: null,
    importError: null,
    relationshipError: null,
    report: null,
    reportBlobUrl: null,
    reportBlobJson: null,
    outputs: [],
    lastRunIdAccepted: null,
    cancelledCount: 0,
    staleResultsIgnored: 0,
    showRawPreview: false,
    previewTableHash: null,
    previewPseudoMap: Object.create(null) as Record<string, string>,
  };
}

export function parseNullTokens(extraInput: string): string[] {
  const tokens = new Set<string>(['']);
  for (const part of extraInput.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length > 0) tokens.add(trimmed);
  }
  return Array.from(tokens);
}

export function revokeOutputs(state: StudioState): void {
  for (const out of state.outputs) {
    URL.revokeObjectURL(out.url);
  }
  state.outputs = [];
}

export function revokeReportBlob(state: StudioState): void {
  if (state.reportBlobUrl) {
    URL.revokeObjectURL(state.reportBlobUrl);
    state.reportBlobUrl = null;
    state.reportBlobJson = null;
  }
}

export function getOrCreateReportBlobUrl(state: StudioState, reportJson: string): string {
  if (state.reportBlobUrl && state.reportBlobJson === reportJson) {
    return state.reportBlobUrl;
  }
  revokeReportBlob(state);
  const url = URL.createObjectURL(new Blob([reportJson], { type: 'application/json;charset=utf-8' }));
  state.reportBlobUrl = url;
  state.reportBlobJson = reportJson;
  return url;
}

export function terminateActiveWorker(state: StudioState): void {
  if (state.activeWorker) {
    state.activeWorker.terminate();
    state.activeWorker = null;
  }
  state.activeRunId = null;
  state.running = false;
}

/**
 * Revokes existing CSV export URLs and downgrades the active report to blocked/pending
 * when any acknowledgment is withdrawn or modified after verification, requiring a fresh
 * verification run before export can become available again.
 */
export function revokeExportApproval(
  state: StudioState,
  scope: 'duplicatePrimaryKeys' | 'unreviewedRetainedFreeText' | 'ambiguousResiduals',
  checked: boolean
): void {
  if (state.activeWorker) {
    terminateActiveWorker(state);
    state.cancelledCount += 1;
  }
  revokeOutputs(state);
  if (scope === 'duplicatePrimaryKeys') state.ackDuplicatePrimaryKeys = checked;
  if (scope === 'unreviewedRetainedFreeText') state.ackUnreviewedRetainedFreeText = checked;
  if (scope === 'ambiguousResiduals') state.ackAmbiguousResiduals = checked;

  if (state.report) {
    const r = state.report;
    const req = r.maskingReview.required;
    const nextFulfilled = {
      duplicatePrimaryKeys: false,
      unreviewedRetainedFreeText: false,
      ambiguousResiduals: false,
    };
    const pending: Array<'duplicatePrimaryKeys' | 'unreviewedRetainedFreeText' | 'ambiguousResiduals'> = [];
    if (req.duplicatePrimaryKeys) pending.push('duplicatePrimaryKeys');
    if (req.unreviewedRetainedFreeText) pending.push('unreviewedRetainedFreeText');
    if (req.ambiguousResiduals) pending.push('ambiguousResiduals');

    r.exportAllowed = false;
    r.exportedFileLabels = [];
    r.maskingReview.fulfilled = nextFulfilled;
    r.maskingReview.pendingAcknowledgments = pending;
    r.maskingReview.requiresAcknowledgment = pending.length > 0;
    if (pending.length > 0 || r.maskingReview.blockedByConfirmedResiduals) {
      r.maskingReview.status = 'BLOCKED';
    }
    const msg = 'Acknowledgment changed after verification; downloadable outputs were revoked. Run "Re-verify & Apply" to re-bind approval.';
    if (!r.maskingReview.reasons.includes(msg)) {
      r.maskingReview.reasons.push(msg);
    }
    revokeReportBlob(state);
  }
}

/**
 * Invalidates prior approvals, clears downloadable outputs, advances preview generation,
 * and terminates any in-flight worker so stale results can never publish obsolete downloads.
 */
export function invalidateApprovalAndCancel(state: StudioState, clearReport = false): void {
  if (state.activeWorker) {
    terminateActiveWorker(state);
    state.cancelledCount++;
  }
  state.previewGeneration += 1;
  revokeOutputs(state);
  state.ackDuplicatePrimaryKeys = false;
  state.ackUnreviewedRetainedFreeText = false;
  state.ackAmbiguousResiduals = false;
  state.localApprovalBinding = null;
  state.previewTableHash = null;
  state.previewPseudoMap = Object.create(null) as Record<string, string>;
  if (clearReport) {
    state.report = null;
    revokeReportBlob(state);
  }
}

export function isExportStrictlyAllowed(state: StudioState): boolean {
  const r = state.report;
  if (!r) return false;
  return (
    r.exportAllowed &&
    r.integrity.status === 'PASS' &&
    r.residuals.confirmed.total === 0 &&
    !r.maskingReview.requiresAcknowledgment &&
    !r.maskingReview.staleAcknowledgmentRejected &&
    r.maskingReview.status !== 'BLOCKED' &&
    state.outputs.length > 0
  );
}

export function buildConfigFromState(state: StudioState, defaultLimits: MaskingConfig['limits']): Omit<MaskingConfig, 'testKeyBytes'> {
  return {
    schema: {
      tables: state.tables.map((t) => ({
        name: t.tableName,
        fileName: `${t.tableName}.csv`,
        primaryKey: state.primaryKeys[t.tableName] ?? t.parsed.headers[0] ?? 'id',
        columns: { ...(state.columns[t.tableName] ?? {}) },
      })),
      relationships: state.relationships
        .filter((r) => r.confirmed)
        .map((r) => ({
          name: r.name,
          fromTable: r.fromTable,
          fromColumn: r.fromColumn,
          toTable: r.toTable,
          toColumn: r.toColumn,
          domain: r.domain,
        })),
    },
    limits: { ...defaultLimits },
    nullTokens: parseNullTokens(state.extraNullTokensInput),
    digestHexLength: state.digestHexLength,
    maxCollisionAttempts: 1024,
    formulaGuard: state.formulaGuard,
    allowSignedNumericLiterals: state.allowSignedNumericLiterals,
    residualSubstringMinLength: 5,
    residualNumericAmbiguousMaxLength: 7,
    acknowledgments: {
      duplicatePrimaryKeys: state.ackDuplicatePrimaryKeys,
      unreviewedRetainedFreeText: state.ackUnreviewedRetainedFreeText,
      ambiguousResiduals: state.ackAmbiguousResiduals,
      ...(state.localApprovalBinding ? { boundRunFingerprint: state.localApprovalBinding.runFingerprint } : {}),
    },
    maxReportSamples: 25,
    strictCsv: true,
  };
}
