import { describe, expect, it } from 'vitest';
import { ResidualMatcher } from '../src/csv/aho-corasick';
import { CsvParseError, DEFAULT_PARSER_LIMITS, parseCsvString } from '../src/csv/parser';
import { runMaskingPipeline } from '../src/engine/pipeline';
import { createDefaultConfig, SchemaValidationError } from '../src/engine/schema';
import { verifyMaskedOutputs, type TableMaskStats } from '../src/engine/verifier';
import { SessionPseudonymizer } from '../src/crypto/pseudonymizer';
import type { WorkerInputFile } from '../src/types';

function makeFile(tableName: string, fileName: string, csv: string): WorkerInputFile {
  const bytes = new TextEncoder().encode(csv);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { tableName, fileName, mimeType: 'text/csv', buffer };
}

describe('Phase 1A final review hardening', () => {
  it('defaults to conservative resource limits tuned for 50k benchmark and rejects oversized combined row counts', () => {
    expect(DEFAULT_PARSER_LIMITS.maxFileSizeBytes).toBe(10 * 1024 * 1024);
    expect(DEFAULT_PARSER_LIMITS.maxTotalBytes).toBe(20 * 1024 * 1024);
    expect(DEFAULT_PARSER_LIMITS.maxRowsPerTable).toBe(50_000);
    expect(DEFAULT_PARSER_LIMITS.maxTotalRows).toBe(75_000);
    expect(DEFAULT_PARSER_LIMITS.maxColumns).toBe(64);
    expect(DEFAULT_PARSER_LIMITS.maxFieldLength).toBe(32 * 1024);

    // Exceeding row limit fails closed
    expect(() =>
      parseCsvString('id\n' + '1\n'.repeat(50_001), {
        tableName: 'customers',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(CsvParseError);
  });

  it('defaults to 128-bit truncation and empty-only null markers (pseudonymizing NA/NULL)', async () => {
    const customersCsv = [
      'customer_id,full_name,email,phone,country,tier,notes',
      'NA,User One,u1@example.invalid,1,US,pro,clean',
      'NULL,User Two,u2@example.invalid,2,US,pro,clean',
      'N/A,User Three,u3@example.invalid,3,US,pro,clean',
      'null,User Four,u4@example.invalid,4,US,pro,clean',
      ',User Five,u5@example.invalid,5,US,pro,clean',
    ].join('\n') + '\n';
    const ordersCsv = [
      'order_id,customer_id,amount,currency,status,created_at,shipping_note',
      'O1,NA,10.00,USD,paid,2026-01-01,ok',
      'O2,NULL,20.00,USD,paid,2026-01-01,ok',
      'O3,N/A,30.00,USD,paid,2026-01-01,ok',
      'O4,null,40.00,USD,paid,2026-01-01,ok',
      'O5,,50.00,USD,paid,2026-01-01,ok',
    ].join('\n') + '\n';
    const ticketsCsv = [
      'ticket_id,customer_id,order_id,subject,body,priority,external_ref',
      'T1,NA,O1,s,b,low,NA',
    ].join('\n') + '\n';
    const files = [
      makeFile('customers', 'customers.csv', customersCsv),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    const c1 = createDefaultConfig();
    expect(c1.digestHexLength).toBe(32);
    expect(c1.nullTokens).toEqual(['']);
    const pass1 = await runMaskingPipeline(files, c1);
    expect(pass1.report.exportAllowed).toBe(false);
    expect(pass1.report.maskingReview.pendingAcknowledgments).toEqual(['unreviewedRetainedFreeText']);

    const c2 = createDefaultConfig();
    c2.acknowledgments = {
      duplicatePrimaryKeys: false,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: false,
      boundRunFingerprint: pass1.approvalBinding.runFingerprint,
    };
    const res = await runMaskingPipeline(files, c2);

    expect(res.report.crypto.effectiveBits).toBe(128);
    expect(res.report.integrity.status).toBe('PASS');
    expect(res.report.exportAllowed).toBe(true);
    expect(res.report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(res.report.maskingReview.pendingAcknowledgments).toEqual([]);
    const custOut = res.outputs.find((o) => o.name === 'customers')!.csvText;
    expect(custOut).not.toMatch(/^(NA|NULL|N\/A|null),/m);
    expect(custOut).toMatch(/^cust_[0-9a-f]{32},/m);
  });

  it('hard-blocks export on confirmed residual identifier leaks EVEN IF all acknowledgments match', async () => {
    const matcher = new ResidualMatcher();
    matcher.addPattern('CUST-90421', 'customer_id', false);
    matcher.addPattern('10001', 'order_id', true);
    matcher.build();
    expect(matcher.scanBest('prefixCUST-90421suffix')?.isAmbiguousNumeric).toBe(false);
    expect(matcher.scanBest('Order note #10001')?.isAmbiguousNumeric).toBe(true);

    const customersCsv = [
      'customer_id,full_name,email,phone,country,tier,notes',
      'CUST-90421,Alice,a@example.invalid,1,US,pro,"abcCUST-90421xyz"',
    ].join('\n') + '\n';
    const ordersCsv = [
      'order_id,customer_id,amount,currency,status,created_at,shipping_note',
      '10001,CUST-90421,99.00,USD,paid,2026-01-01,"Invoice #10001 shipped"',
    ].join('\n') + '\n';
    const ticketsCsv = [
      'ticket_id,customer_id,order_id,subject,body,priority,external_ref',
      'TKT-55555,CUST-90421,10001,"Synthetic inquiry #10001","ok",low,EXT-1',
    ].join('\n') + '\n';
    const files = [
      makeFile('customers', 'customers.csv', customersCsv),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    const pass1 = await runMaskingPipeline(files, createDefaultConfig());
    expect(pass1.report.residuals.confirmed.concatenatedInOtherColumns).toBe(1);
    expect(pass1.report.residuals.heuristicAmbiguous.numericInOtherColumns).toBe(2);
    expect(pass1.report.maskingReview.blockedByConfirmedResiduals).toBe(true);
    expect(pass1.report.exportAllowed).toBe(false);
    expect(pass1.outputs).toEqual([]);

    // Attempt to bypass confirmed residual leak with ALL acknowledgments + exact matching fingerprint
    const bypassConfig = createDefaultConfig();
    bypassConfig.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: true,
      boundRunFingerprint: pass1.approvalBinding.runFingerprint,
    };
    const bypassRes = await runMaskingPipeline(files, bypassConfig);
    expect(bypassRes.report.maskingReview.blockedByConfirmedResiduals).toBe(true);
    expect(bypassRes.report.maskingReview.status).toBe('BLOCKED');
    expect(bypassRes.report.exportAllowed).toBe(false);
    expect(bypassRes.outputs).toEqual([]);

    // Resolve the confirmed residual by redacting customers.notes -> fresh bound acks succeed!
    const fixedConfig1 = createDefaultConfig();
    fixedConfig1.schema.tables[0]!.columns.notes = { kind: 'redact', replacement: '[REDACTED_NOTE]' };
    const fixedPass1 = await runMaskingPipeline(files, fixedConfig1);
    expect(fixedPass1.report.residuals.confirmed.total).toBe(0);
    expect(fixedPass1.report.maskingReview.blockedByConfirmedResiduals).toBe(false);
    expect(fixedPass1.report.exportAllowed).toBe(false); // still needs fresh ack bound to NEW fingerprint

    const fixedConfig2 = createDefaultConfig();
    fixedConfig2.schema.tables[0]!.columns.notes = { kind: 'redact', replacement: '[REDACTED_NOTE]' };
    fixedConfig2.acknowledgments = {
      duplicatePrimaryKeys: false,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: true,
      boundRunFingerprint: fixedPass1.approvalBinding.runFingerprint,
    };
    const fixedRes = await runMaskingPipeline(files, fixedConfig2);
    expect(fixedRes.report.integrity.status).toBe('PASS');
    expect(fixedRes.report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(fixedRes.report.maskingReview.pendingAcknowledgments).toEqual([]);
    expect(fixedRes.report.exportAllowed).toBe(true);
    expect(fixedRes.outputs.length).toBe(3);
  });

  it('rejects stale acknowledgments when input data, rules, or fingerprint change, and keeps scopes separate', async () => {
    const customersV1 = [
      'customer_id,full_name,email,phone,country,tier,notes',
      'C1,A,a@example.invalid,1,US,pro,clean',
      'C1,B,b@example.invalid,2,US,pro,clean',
    ].join('\n') + '\n';
    const customersV2 = customersV1.replace('clean', 'modified');
    const ordersCsv = 'order_id,customer_id,amount,currency,status,created_at,shipping_note\nO1,C1,10,USD,paid,2026-01-01,ok\n';
    const ticketsCsv = 'ticket_id,customer_id,order_id,subject,body,priority,external_ref\nT1,C1,O1,ok,ok,low,E1\n';

    const filesV1 = [
      makeFile('customers', 'customers.csv', customersV1),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];
    const filesV2 = [
      makeFile('customers', 'customers.csv', customersV2),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    const pass1 = await runMaskingPipeline(filesV1, createDefaultConfig());
    const fp1 = pass1.approvalBinding.runFingerprint;
    expect(pass1.report.maskingReview.pendingAcknowledgments).toEqual([
      'duplicatePrimaryKeys',
      'unreviewedRetainedFreeText',
    ]);

    // 1. Only duplicatePrimaryKeys acknowledged -> unreviewedRetainedFreeText still blocks export!
    const partial = createDefaultConfig();
    partial.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: false,
      ambiguousResiduals: false,
      boundRunFingerprint: fp1,
    };
    const partialRes = await runMaskingPipeline(filesV1, partial);
    expect(partialRes.report.exportAllowed).toBe(false);
    expect(partialRes.report.maskingReview.fulfilled.duplicatePrimaryKeys).toBe(true);
    expect(partialRes.report.maskingReview.fulfilled.unreviewedRetainedFreeText).toBe(false);
    expect(partialRes.report.maskingReview.pendingAcknowledgments).toEqual(['unreviewedRetainedFreeText']);
    expect(partialRes.outputs).toEqual([]);

    // 2. Input changed by 1 word while reusing old fingerprint -> rejected as stale!
    const staleInput = createDefaultConfig();
    staleInput.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: false,
      boundRunFingerprint: fp1,
    };
    const staleInputRes = await runMaskingPipeline(filesV2, staleInput);
    expect(staleInputRes.report.maskingReview.staleAcknowledgmentRejected).toBe(true);
    expect(staleInputRes.report.exportAllowed).toBe(false);
    expect(staleInputRes.outputs).toEqual([]);

    // 3. Rule/nullToken changed while reusing old fingerprint -> rejected as stale!
    const staleRule = createDefaultConfig();
    staleRule.nullTokens = ['', 'NULL'];
    staleRule.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: false,
      boundRunFingerprint: fp1,
    };
    const staleRuleRes = await runMaskingPipeline(filesV1, staleRule);
    expect(staleRuleRes.report.maskingReview.staleAcknowledgmentRejected).toBe(true);
    expect(staleRuleRes.report.exportAllowed).toBe(false);
    expect(staleRuleRes.outputs).toEqual([]);

    // 4. Both scopes acknowledged with exact current fingerprint -> succeeds with requiresAcknowledgment=false!
    const validAck = createDefaultConfig();
    validAck.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: false,
      boundRunFingerprint: fp1,
    };
    const validRes = await runMaskingPipeline(filesV1, validAck);
    expect(validRes.report.integrity.status).toBe('PASS');
    expect(validRes.report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(validRes.report.maskingReview.pendingAcknowledgments).toEqual([]);
    expect(validRes.report.maskingReview.staleAcknowledgmentRejected).toBe(false);
    expect(validRes.report.exportAllowed).toBe(true);
    expect(validRes.outputs.length).toBe(3);
  });

  it('redacts sensitive table names, column names, null tokens, paths, and raw IDs from shareable reports', async () => {
    const config = createDefaultConfig();
    config.nullTokens = ['', 'CLIENT_SECRET_SENTINEL'];
    config.schema.tables = [
      {
        name: 'acme_vip_patients',
        fileName: 'vip.csv',
        primaryKey: 'patient_mrn_id',
        columns: {
          patient_mrn_id: { kind: 'pseudonymize', domain: 'secret_mrn_domain', prefix: 'p_' },
          secret_mrn_note: { kind: 'retain', freeText: true, reviewed: false },
        },
      },
    ];
    config.schema.relationships = [];

    const res = await runMaskingPipeline(
      [
        makeFile(
          'acme_vip_patients',
          '/Users/private/john_doe_vip.csv',
          'patient_mrn_id,secret_mrn_note\nMRN-88421,ref:MRN-88421\n'
        ),
      ],
      config
    );

    const json = JSON.stringify(res.report);
    expect(json).not.toContain('acme_vip_patients');
    expect(json).not.toContain('patient_mrn_id');
    expect(json).not.toContain('secret_mrn_note');
    expect(json).not.toContain('secret_mrn_domain');
    expect(json).not.toContain('CLIENT_SECRET_SENTINEL');
    expect(json).not.toContain('/Users/private');
    expect(json).not.toContain('john_doe_vip');
    expect(json).not.toContain('MRN-88421');
    expect(res.report.reportRedaction).toBe('generic_labels_v1');
    expect(res.report.nullTokenConfigSummary).toEqual({
      count: 2,
      includesEmptyString: true,
      customTokenCount: 1,
    });
    expect(res.report.tables[0]?.tableLabel).toBe('table_1');
  });

  it('prevents formula-injection handling from mutating confirmed PK/FK key semantics and fails closed on unsafe prefix/missing rule/tamper', async () => {
    const customersCsv = 'customer_id,full_name,email,phone,country,tier,notes\n=ID1,A,a@x,1,US,pro,"=SUM(A1:A2)"\n';
    const ordersCsv = 'order_id,customer_id,amount,currency,status,created_at,shipping_note\n@ORD-1,=ID1,-25.00,USD,paid,2026-01-01,ok\n';
    const ticketsCsv = 'ticket_id,customer_id,order_id,subject,body,priority,external_ref\nT1,=ID1,@ORD-1,ok,ok,low,E1\n';
    const files = [
      makeFile('customers', 'customers.csv', customersCsv),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    const res = await runMaskingPipeline(files, createDefaultConfig());
    expect(res.report.integrity.status).toBe('PASS');
    for (const t of res.report.tables) {
      expect(t.formulaMutatedKeyCells).toBe(0);
      expect(t.remainingFormulaLikeCells).toBe(0);
    }

    // Unsafe prefix fails closed
    const badPrefix = createDefaultConfig();
    badPrefix.schema.tables[0]!.columns.customer_id = { kind: 'pseudonymize', domain: 'customer_id', prefix: '=cust_' };
    await expect(runMaskingPipeline(files, badPrefix)).rejects.toThrow(SchemaValidationError);

    // Undeclared column fails closed
    const extraColFiles = [
      makeFile('customers', 'customers.csv', 'customer_id,full_name,email,phone,country,tier,notes,extra_pii\nC1,A,a@x,1,US,pro,ok,secret\n'),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];
    await expect(runMaskingPipeline(extraColFiles, createDefaultConfig())).rejects.toThrow(/no explicit retain\/drop\/redact\/pseudonymize rule/);

    // Tampered FK in independent verifier fails closed
    const cfg = createDefaultConfig();
    const p = await SessionPseudonymizer.create({ digestHexLength: 32, maxCollisionAttempts: 32, nullTokens: [''], maxCollisionSamples: 5 });
    const mC1 = await p.pseudonymize('customer_id', 'C1', 'cust_');
    const mO1 = await p.pseudonymize('order_id', 'O1', 'ord_');
    const mT1 = await p.pseudonymize('ticket_id', 'T1', 'tkt_');
    const mE1 = await p.pseudonymize('external_ref', 'E1', 'ext_');
    const stats: TableMaskStats = {
      droppedColumns: [],
      redactedColumns: [],
      pseudonymizedColumns: [],
      retainedColumns: [],
      unreviewedFreeTextColumns: [],
      formulaMutatedKeyCells: 0,
      sourceFormulaLikeCells: 0,
      neutralizedFormulaCells: 0,
    };
    const vRes = await verifyMaskedOutputs(
      cfg,
      new Map([
        ['customers', parseCsvString('customer_id,full_name,email,phone,country,tier,notes\nC1,A,a@x,1,US,pro,ok\n', { tableName: 'customers', limits: cfg.limits, strict: true })],
        ['orders', parseCsvString('order_id,customer_id,amount,currency,status,created_at,shipping_note\nO1,C1,10,USD,paid,2026-01-01,ok\n', { tableName: 'orders', limits: cfg.limits, strict: true })],
        ['support_tickets', parseCsvString('ticket_id,customer_id,order_id,subject,body,priority,external_ref\nT1,C1,O1,ok,ok,low,E1\n', { tableName: 'support_tickets', limits: cfg.limits, strict: true })],
      ]),
      new Map([
        ['customers', `customer_id,full_name,email,country,tier,notes\n${mC1},[R],[R],US,pro,ok\n`],
        ['orders', `order_id,customer_id,amount,currency,status,created_at,shipping_note\n${mO1},cust_broken,10,USD,paid,2026-01-01,ok\n`],
        ['support_tickets', `ticket_id,customer_id,order_id,subject,body,priority,external_ref\n${mT1},${mC1},${mO1},ok,ok,low,${mE1}\n`],
      ]),
      new Map([['customers', { ...stats, droppedColumns: ['phone'] }], ['orders', stats], ['support_tickets', stats]]),
      p
    );
    expect(vRes.integrity.status).toBe('FAIL');
    expect(vRes.exportAllowed).toBe(false);
  });
});
