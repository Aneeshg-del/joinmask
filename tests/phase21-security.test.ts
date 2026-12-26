import { describe, expect, it } from 'vitest';
import { DEFAULT_PARSER_LIMITS, parseCsvString } from '../src/csv/parser';
import { runMaskingPipeline } from '../src/engine/pipeline';
import {
  createTableScopedDomain,
  enforceLinkedDomains,
  inferColumnActions,
  suggestRelationships,
  validateRelationshipCandidate,
  type ManagedRelationship,
} from '../src/engine/relationships';
import { createDefaultConfig } from '../src/engine/schema';
import {
  createInitialState,
  getOrCreateReportBlobUrl,
  isExportStrictlyAllowed,
  revokeExportApproval,
  revokeReportBlob,
} from '../src/ui/state';
import type { MaskingConfig, WorkerInputFile } from '../src/types';

function makeFile(tableName: string, csv: string): WorkerInputFile {
  const bytes = new TextEncoder().encode(csv);
  return {
    tableName,
    fileName: `${tableName}.csv`,
    mimeType: 'text/csv',
    buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe('Phase 2.1 P0/P1/P2 security, privacy & correctness regressions', () => {
  it('P0-1: unknown columns never default to reviewed:true and sensitive columns are dropped/redacted conservatively', () => {
    const csv =
      'id,passport_number,dob,password,api_key,email,home_address,mystery_field,unfamiliar_col\n' +
      '1,P1234567,1990-01-01,hunter2,sk-test-123,a@example.invalid,12 Main St,foo,bar\n';
    const parsed = parseCsvString(csv, { tableName: 'accounts', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const actions = inferColumnActions(parsed, 'id');

    expect(actions.passport_number?.kind).toBe('drop');
    expect(actions.password?.kind).toBe('drop');
    expect(actions.api_key?.kind).toBe('drop');
    expect(actions.dob?.kind).toBe('redact');
    expect(actions.email?.kind).toBe('redact');
    expect(actions.home_address?.kind).toBe('redact');

    // Unknown columns MUST NOT default to reviewed: true
    expect(actions.mystery_field).toEqual({ kind: 'retain', freeText: true, reviewed: false });
    expect(actions.unfamiliar_col).toEqual({ kind: 'retain', freeText: true, reviewed: false });
  });

  it('P0-2: withdrawing an acknowledgment after verification immediately revokes exports and blocks re-export until re-verified', async () => {
    const st = createInitialState();
    st.ackDuplicatePrimaryKeys = true;
    st.ackUnreviewedRetainedFreeText = true;
    st.ackAmbiguousResiduals = true;
    st.localApprovalBinding = { runFingerprint: 'f'.repeat(64) };
    st.outputs = [{ name: 'customers', fileName: 'masked_customers.csv', byteLength: 20, rowCount: 1, url: 'blob:mock-1' }];
    st.report = {
      reportRedaction: 'generic_labels_v1',
      integrity: { status: 'PASS', checksPassed: [], failures: [] },
      maskingReview: {
        status: 'REVIEW_REQUIRED',
        requiresAcknowledgment: false,
        blockedByConfirmedResiduals: false,
        staleAcknowledgmentRejected: false,
        approvalBindingRequired: true,
        required: { duplicatePrimaryKeys: true, unreviewedRetainedFreeText: true, ambiguousResiduals: false },
        fulfilled: { duplicatePrimaryKeys: true, unreviewedRetainedFreeText: true, ambiguousResiduals: false },
        pendingAcknowledgments: [],
        reasons: [],
        warnings: [],
      },
      exportAllowed: true,
      nullTokenConfigSummary: { count: 1, includesEmptyString: true, customTokenCount: 0 },
      exportedFileLabels: ['masked_table_1.csv'],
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
      totalSourceRows: 1,
      totalMaskedRows: 1,
      totalSourceBytes: 10,
      totalMaskedBytes: 20,
      disclaimers: [],
    };
    let terminated = false;
    st.activeWorker = { terminate: () => { terminated = true; } } as unknown as Worker;

    expect(isExportStrictlyAllowed(st)).toBe(true);

    // Withdraw duplicatePrimaryKeys acknowledgment -> immediate revocation & worker termination!
    revokeExportApproval(st, 'duplicatePrimaryKeys', false);
    expect(terminated).toBe(true);
    expect(st.outputs).toEqual([]);
    expect(st.report.exportAllowed).toBe(false);
    expect(st.report.exportedFileLabels).toEqual([]);
    expect(st.report.maskingReview.status).toBe('BLOCKED');
    expect(st.report.maskingReview.requiresAcknowledgment).toBe(true);
    expect(st.report.maskingReview.pendingAcknowledgments).toEqual(['duplicatePrimaryKeys', 'unreviewedRetainedFreeText']);
    expect(isExportStrictlyAllowed(st)).toBe(false);

    // Even re-checking the box does NOT re-enable export until a fresh verification run completes!
    revokeExportApproval(st, 'duplicatePrimaryKeys', true);
    expect(st.report.exportAllowed).toBe(false);
    expect(st.outputs).toEqual([]);
    expect(isExportStrictlyAllowed(st)).toBe(false);
  });

  it('P0-3: changing ANY material config property invalidates runFingerprint even when verification counts are unchanged', async () => {
    const files = [
      makeFile('customers', 'customer_id,full_name,email,phone,country,tier,notes\nC1,Alice,a@x,1,US,pro,clean\n'),
      makeFile('orders', 'order_id,customer_id,amount,currency,status,created_at,shipping_note\nO1,C1,10,USD,paid,2026-01-01,ok\n'),
      makeFile('support_tickets', 'ticket_id,customer_id,order_id,subject,body,priority,external_ref\nT1,C1,O1,ok,ok,low,E1\n'),
    ];

    const base = createDefaultConfig();
    const baseRes = await runMaskingPipeline(files, base);
    const baseFp = baseRes.approvalBinding.runFingerprint;
    expect(JSON.stringify(baseRes.report)).not.toContain(baseFp);

    const mutateAndFp = async (mutator: (c: Omit<MaskingConfig, 'testKeyBytes'>) => void): Promise<string> => {
      const cfg = structuredClone(createDefaultConfig());
      mutator(cfg);
      const r = await runMaskingPipeline(files, cfg);
      // Confirm stale fingerprint from base is rejected on this modified config!
      const stale = structuredClone(cfg);
      stale.acknowledgments = {
        duplicatePrimaryKeys: true,
        unreviewedRetainedFreeText: true,
        ambiguousResiduals: true,
        boundRunFingerprint: baseFp,
      };
      const staleRes = await runMaskingPipeline(files, stale);
      expect(staleRes.report.maskingReview.staleAcknowledgmentRejected).toBe(true);
      expect(staleRes.report.exportAllowed).toBe(false);
      return r.approvalBinding.runFingerprint;
    };

    const fps = new Map<string, string>();
    // 1. Prefix change
    fps.set('prefix', await mutateAndFp((c) => {
      c.schema.tables[0]!.columns.customer_id = { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cid_' };
      c.schema.tables[1]!.columns.customer_id = { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cid_' };
      c.schema.tables[2]!.columns.customer_id = { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cid_' };
    }));
    // 2. Domain rename (same relationships, same counts!)
    fps.set('domain', await mutateAndFp((c) => {
      c.schema.tables[0]!.columns.customer_id = { kind: 'pseudonymize', domain: 'acct_id', prefix: 'cust_' };
      c.schema.tables[1]!.columns.customer_id = { kind: 'pseudonymize', domain: 'acct_id', prefix: 'cust_' };
      c.schema.tables[2]!.columns.customer_id = { kind: 'pseudonymize', domain: 'acct_id', prefix: 'cust_' };
      c.schema.relationships[0]!.domain = 'acct_id';
      c.schema.relationships[1]!.domain = 'acct_id';
    }));
    // 3. Redaction replacement value
    fps.set('redaction', await mutateAndFp((c) => {
      c.schema.tables[0]!.columns.email = { kind: 'redact', replacement: '[EMAIL_REMOVED]' };
    }));
    // 4. Null markers
    fps.set('nullTokens', await mutateAndFp((c) => {
      c.nullTokens = ['', 'NA'];
    }));
    // 5. Digest hex length
    fps.set('digestHexLength', await mutateAndFp((c) => {
      c.digestHexLength = 24;
    }));
    // 6. Formula guard mode
    fps.set('formulaGuard', await mutateAndFp((c) => {
      c.formulaGuard = 'redact';
    }));
    // 7. Residual thresholds
    fps.set('residualMinLen', await mutateAndFp((c) => {
      c.residualSubstringMinLength = 6;
    }));
    // 8. Numeric ambiguous max len
    fps.set('residualNumMaxLen', await mutateAndFp((c) => {
      c.residualNumericAmbiguousMaxLength = 8;
    }));
    // 9. Removed confirmed relationship
    fps.set('relationshipRemoved', await mutateAndFp((c) => {
      c.schema.relationships = c.schema.relationships.slice(0, 2);
    }));
    // 10. maxCollisionAttempts
    fps.set('maxCollisionAttempts', await mutateAndFp((c) => {
      c.maxCollisionAttempts = 512;
    }));
    // 11. strictCsv
    fps.set('strictCsv', await mutateAndFp((c) => {
      c.strictCsv = false;
    }));
    // 12. allowSignedNumericLiterals
    fps.set('signedNumerics', await mutateAndFp((c) => {
      c.allowSignedNumericLiterals = false;
    }));

    for (const [label, fp] of fps) {
      expect(fp, `Mutation "${label}" must produce a distinct fingerprint`).not.toBe(baseFp);
    }
  });

  it('P1-6: isolates unrelated PKs named "id", detects domain/PK conflicts, distinguishes coincidental overlap, and resists reserved keys', async () => {
    const tA = parseCsvString('id,note\n1001,a\n1002,b\n', { tableName: 'alpha', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const tB = parseCsvString('id,ext_code,note\n1001,1001,x\n1002,1002,y\n', { tableName: 'beta', limits: DEFAULT_PARSER_LIMITS, strict: true });

    const aActions = inferColumnActions(tA, 'id');
    const bActions = inferColumnActions(tB, 'id');
    expect(aActions.id?.kind).toBe('pseudonymize');
    expect(bActions.id?.kind).toBe('pseudonymize');
    if (aActions.id?.kind === 'pseudonymize' && bActions.id?.kind === 'pseudonymize') {
      expect(aActions.id.domain).not.toBe(bActions.id.domain);
    }

    // Run end-to-end with unrelated tables both having PK "id" and identical source values "1001","1002"
    const res = await runMaskingPipeline(
      [makeFile('alpha', 'id,note\n1001,a\n1002,b\n'), makeFile('beta', 'id,note\n1001,x\n1002,y\n')],
      {
        ...createDefaultConfig(),
        schema: {
          tables: [
            { name: 'alpha', fileName: 'alpha.csv', primaryKey: 'id', columns: aActions },
            { name: 'beta', fileName: 'beta.csv', primaryKey: 'id', columns: inferColumnActions(parseCsvString('id,note\n1001,x\n1002,y\n', { tableName: 'beta', limits: DEFAULT_PARSER_LIMITS, strict: true }), 'id') },
          ],
          relationships: [],
        },
      }
    );
    expect(res.report.domainIsolation.length).toBe(1);
    expect(res.report.domainIsolation[0]?.sharedSourceValuesCount).toBe(2);
    expect(res.report.domainIsolation[0]?.overlappingMaskedValuesCount).toBe(0);
    expect(res.report.domainIsolation[0]?.isolated).toBe(true);

    // Coincidental numeric overlap is clearly labeled coincidental_overlap
    const sugs = suggestRelationships([tA, tB], { alpha: 'id', beta: 'id' }, [], new Set());
    const extSug = sugs.find((s) => s.fromTable === 'beta' && s.fromColumn === 'ext_code' && s.toTable === 'alpha');
    expect(extSug?.matchKind).toBe('coincidental_overlap');

    // Candidate validation rejects linking a PK as FK, non-PK target, and conflicting domain groups
    const existing: ManagedRelationship[] = [
      { id: 'beta.ext_code->alpha.id', name: 'l1', fromTable: 'beta', fromColumn: 'ext_code', toTable: 'alpha', toColumn: 'id', domain: 'dom_a', confirmed: true, source: 'manual' },
      { id: 'gamma.ref->delta.id', name: 'l2', fromTable: 'gamma', fromColumn: 'ref', toTable: 'delta', toColumn: 'id', domain: 'dom_b', confirmed: true, source: 'manual' },
    ];
    expect(validateRelationshipCandidate('beta', 'id', 'alpha', 'id', 'dom_a', { alpha: 'id', beta: 'id' }, existing).code).toBe('SOURCE_IS_PK');
    expect(validateRelationshipCandidate('beta', 'note', 'alpha', 'note', 'dom_a', { alpha: 'id', beta: 'id' }, existing).code).toBe('TARGET_NOT_PK');
    expect(validateRelationshipCandidate('beta', 'ext_code', 'delta', 'id', 'dom_b', { alpha: 'id', beta: 'id', delta: 'id' }, existing).code).toBe('DOMAIN_CONFLICT');

    // enforceLinkedDomains throws on conflicting domains for same column
    const cols = {
      alpha: inferColumnActions(tA, 'id'),
      beta: inferColumnActions(tB, 'id'),
    };
    expect(() =>
      enforceLinkedDomains(cols, [
        { id: '1', name: 'r1', fromTable: 'beta', fromColumn: 'ext_code', toTable: 'alpha', toColumn: 'id', domain: 'd1', confirmed: true, source: 'manual' },
        { id: '2', name: 'r2', fromTable: 'beta', fromColumn: 'ext_code', toTable: 'gamma', toColumn: 'id', domain: 'd2', confirmed: true, source: 'manual' },
      ])
    ).toThrow(/Conflicting domains/);

    // Reserved JS keys (__proto__, constructor, prototype) handled safely without prototype pollution
    const evilCsv = '__proto__,constructor,prototype,id\na,b,c,1\n';
    const evilParsed = parseCsvString(evilCsv, { tableName: 'evil', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const evilActions = inferColumnActions(evilParsed, 'id');
    expect(({} as Record<string, unknown>)['__proto__']).toBe(Object.prototype);
    expect(evilActions['__proto__']).toEqual({ kind: 'retain', freeText: true, reviewed: false });
    expect(evilActions['constructor']).toEqual({ kind: 'retain', freeText: true, reviewed: false });
    expect(evilActions['prototype']).toEqual({ kind: 'retain', freeText: true, reviewed: false });
    expect(createTableScopedDomain('__proto__', 'constructor')).not.toBe(
      createTableScopedDomain('proto', 'constructor')
    );
    expect(createTableScopedDomain('__proto__', 'constructor')).toMatch(/^d_\d+_[0-9a-f]+_\d+_[0-9a-f]+$/);
  });

  it('P2-7: reuses report Blob URL when JSON is unchanged and revokes cleanly on replacement/reset', () => {
    const st = createInitialState();
    const u1 = getOrCreateReportBlobUrl(st, '{"a":1}');
    const u1Again = getOrCreateReportBlobUrl(st, '{"a":1}');
    expect(u1Again).toBe(u1);
    const u2 = getOrCreateReportBlobUrl(st, '{"a":2}');
    expect(u2).not.toBe(u1);
    expect(st.reportBlobUrl).toBe(u2);
    revokeReportBlob(st);
    expect(st.reportBlobUrl).toBeNull();
    expect(st.reportBlobJson).toBeNull();
  });
});
