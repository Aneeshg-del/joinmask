import { describe, expect, it } from 'vitest';
import { DEFAULT_PARSER_LIMITS, parseCsvString } from '../src/csv/parser';
import { runMaskingPipeline } from '../src/engine/pipeline';
import {
  enforceLinkedDomains,
  getLockedDomainForColumn,
  inferColumnActions,
  inferPrimaryKey,
  suggestRelationships,
  type ManagedRelationship,
} from '../src/engine/relationships';
import { buildSyntheticSampleDataset } from '../src/engine/sample-data';
import { createDefaultConfig } from '../src/engine/schema';
import { createInitialState, invalidateApprovalAndCancel, isExportStrictlyAllowed } from '../src/ui/state';

describe('Phase 2 studio core helpers & privacy boundaries', () => {
  it('excludes input-derived runFingerprint from shareable VerificationReport while keeping local approvalBinding', async () => {
    const sample = buildSyntheticSampleDataset();
    const config = createDefaultConfig();
    const files = sample.map((s) => {
      const b = new TextEncoder().encode(s.csvText);
      return {
        tableName: s.tableName,
        fileName: s.fileName,
        mimeType: 'text/csv',
        buffer: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength),
      };
    });

    const res = await runMaskingPipeline(files, config);
    expect(res.approvalBinding.runFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const reportJson = JSON.stringify(res.report);
    expect(reportJson).not.toContain(res.approvalBinding.runFingerprint);
    expect(reportJson).not.toContain('"runFingerprint"');
    expect(res.report.maskingReview.approvalBindingRequired).toBe(true);
  });

  it('infers primary keys, suggests valid FK->PK relationships, and locks linked domains consistently', () => {
    const sample = buildSyntheticSampleDataset();
    const parsedTables = sample.map((s) =>
      parseCsvString(s.csvText, { tableName: s.tableName, limits: DEFAULT_PARSER_LIMITS, strict: true })
    );

    const pks: Record<string, string> = {};
    const columns: Record<string, ReturnType<typeof inferColumnActions>> = {};
    for (const t of parsedTables) {
      pks[t.name] = inferPrimaryKey(t);
      columns[t.name] = inferColumnActions(t, pks[t.name]!);
    }

    expect(pks.customers).toBe('customer_id');
    expect(pks.orders).toBe('order_id');
    expect(pks.support_tickets).toBe('ticket_id');

    const suggestions = suggestRelationships(parsedTables, pks, [], new Set());
    expect(suggestions.length).toBeGreaterThanOrEqual(3);
    expect(suggestions.some((s) => s.fromTable === 'orders' && s.toTable === 'customers' && s.confidence === 'high')).toBe(true);
    expect(suggestions.some((s) => s.fromTable === 'support_tickets' && s.toTable === 'orders' && s.confidence === 'high')).toBe(true);

    // Override orders.customer_id to an unrelated action, then confirm relationship -> must enforce domain lock!
    columns.orders!.customer_id = { kind: 'retain', freeText: false, reviewed: true };
    const rels: ManagedRelationship[] = [
      {
        id: 'orders.customer_id->customers.customer_id',
        name: 'link_1',
        fromTable: 'orders',
        fromColumn: 'customer_id',
        toTable: 'customers',
        toColumn: 'customer_id',
        domain: 'customer_id',
        confirmed: true,
        source: 'suggested',
      },
    ];
    enforceLinkedDomains(columns, rels);
    expect(columns.orders!.customer_id).toEqual({
      kind: 'pseudonymize',
      domain: 'customer_id',
      prefix: 'cust_',
    });
    expect(getLockedDomainForColumn('orders', 'customer_id', rels)?.linkedTo).toBe('customers.customer_id');
  });

  it('invalidates approvals, revokes export eligibility, and cancels state cleanly on change', () => {
    const st = createInitialState();
    st.ackDuplicatePrimaryKeys = true;
    st.ackUnreviewedRetainedFreeText = true;
    st.ackAmbiguousResiduals = true;
    st.localApprovalBinding = { runFingerprint: 'abc'.repeat(21) + 'a' };
    st.report = {
      reportRedaction: 'generic_labels_v1',
      integrity: { status: 'PASS', checksPassed: [], failures: [] },
      maskingReview: {
        status: 'REVIEW_REQUIRED',
        requiresAcknowledgment: false,
        blockedByConfirmedResiduals: false,
        staleAcknowledgmentRejected: false,
        approvalBindingRequired: true,
        required: { duplicatePrimaryKeys: true, unreviewedRetainedFreeText: true, ambiguousResiduals: true },
        fulfilled: { duplicatePrimaryKeys: true, unreviewedRetainedFreeText: true, ambiguousResiduals: true },
        pendingAcknowledgments: [],
        reasons: [],
        warnings: [],
      },
      exportAllowed: true,
      nullTokenConfigSummary: { count: 1, includesEmptyString: true, customTokenCount: 0 },
      exportedFileLabels: [],
      tables: [],
      relationships: [],
      domainIsolation: [],
      collisions: { totalCollisionsResolved: 0, totalUnresolvedCollisions: 0, maxAttemptsSeen: 0, byDomainLabel: {}, samples: [] },
      residuals: {
        scannedTables: 0,
        scannedCells: 0,
        confirmed: { exactInIdColumns: 0, exactInOtherColumns: 0, concatenatedInOtherColumns: 0, total: 0, byTableColumn: {} },
        heuristicAmbiguous: { numericInOtherColumns: 0, total: 0, byTableColumn: {} },
        substringMinLength: 5,
        numericAmbiguousMaxLength: 7,
        ahoCorasickPatternCount: 0,
        samples: [],
        notes: [],
      },
      crypto: {
        algorithm: 'HMAC-SHA256',
        keyMode: 'ephemeral_non_extractable_session_key',
        digestHexLength: 32,
        effectiveBits: 128,
        domainSeparation: 'length_prefixed_utf8_v1',
        uniqueIdentifiersProcessed: 0,
        hmacInvocations: 0,
        cacheHits: 0,
      },
      timingMs: { total: 0, validateAndRead: 0, parse: 0, maskAndPseudonymize: 0, serialize: 0, independentVerify: 0, residualScan: 0 },
      memoryBefore: { source: 'n/a', available: false, usedJSHeapBytes: null, totalJSHeapBytes: null, jsHeapLimitBytes: null, note: '' },
      memoryAfter: { source: 'n/a', available: false, usedJSHeapBytes: null, totalJSHeapBytes: null, jsHeapLimitBytes: null, note: '' },
      totalSourceRows: 0,
      totalMaskedRows: 0,
      totalSourceBytes: 0,
      totalMaskedBytes: 0,
      disclaimers: [],
    };
    st.outputs = [{ name: 't', fileName: 'masked_t.csv', byteLength: 10, rowCount: 1, url: 'blob:mock' }];
    // Fake worker stub
    let terminated = false;
    st.activeWorker = { terminate: () => { terminated = true; } } as unknown as Worker;

    expect(isExportStrictlyAllowed(st)).toBe(true);

    invalidateApprovalAndCancel(st, true);
    expect(terminated).toBe(true);
    expect(st.cancelledCount).toBe(1);
    expect(st.ackDuplicatePrimaryKeys).toBe(false);
    expect(st.ackUnreviewedRetainedFreeText).toBe(false);
    expect(st.ackAmbiguousResiduals).toBe(false);
    expect(st.localApprovalBinding).toBeNull();
    expect(st.outputs).toEqual([]);
    expect(st.report).toBeNull();
    expect(isExportStrictlyAllowed(st)).toBe(false);
  });
});
