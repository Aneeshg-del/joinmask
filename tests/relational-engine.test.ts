import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMaskingPipeline } from '../src/engine/pipeline';
import { createDefaultConfig } from '../src/engine/schema';
import type { WorkerInputFile } from '../src/types';

function makeFile(tableName: string, fileName: string, csv: string): WorkerInputFile {
  const bytes = new TextEncoder().encode(csv);
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { tableName, fileName, mimeType: 'text/csv', buffer };
}

describe('Relational masking engine & all 12 regression fixtures', () => {
  it('handles repeated IDs, nulls, leading zeroes, duplicate PKs, orphans, Unicode, quotes, multiline, formulas, domain overlap, and residual ID leaks', async () => {
    const customersCsv = [
      'customer_id,full_name,email,phone,country,tier,notes',
      '00001,"Müller, Jörg",a@example.invalid,+00-1,DE,pro,"Multiline\nnote with ""quote"" 日本語"',
      '00001,"Dup Customer",dup@example.invalid,+00-2,DE,free,"Duplicate PK row"',
      '1,"Unpadded One",b@example.invalid,+00-3,US,pro,"=SUM(A1:A2)"',
      ',Empty PK,c@example.invalid,+00-4,IN,free,"Legacy note mentions 00001 directly"',
      '00100,Overlap User,d@example.invalid,+00-5,SG,team,"+CMD|\' /C calc\'!A0"',
    ].join('\n') + '\n';

    const ordersCsv = [
      'order_id,customer_id,amount,currency,status,created_at,shipping_note',
      '00001,00001,100.00,EUR,paid,2026-01-01,"Leave at gate, ""north"""',
      '00002,00001,-12.50,EUR,refunded,2026-01-02,"Valid negative amount"',
      '00003,1,20.00,USD,paid,2026-01-03,"-1+1"',
      '00004,99999,50.00,USD,pending,2026-01-04,"Pre-existing orphan FK"',
      '00005,NULL,10.00,USD,paid,2026-01-05,"Null sentinel FK"',
      '00100,00100,75.00,SGD,shipped,2026-01-06,"Domain overlap test"',
    ].join('\n') + '\n';

    const ticketsCsv = [
      'ticket_id,customer_id,order_id,subject,body,priority,external_ref',
      '00001,00001,00001,"Help, please","See order 00001\n🚀",high,00001',
      '00002,00001,,General question,"@HYPERLINK(""http://example.invalid"")",low,00100',
      '00003,88888,77777,Orphan both,"Both customer and order missing",medium,00002',
    ].join('\n') + '\n';

    const files = [
      makeFile('customers', 'customers.csv', customersCsv),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    // Pass 1: unacknowledged run produces fingerprint and blocks export
    const config1 = createDefaultConfig();
    config1.nullTokens = ['', 'NULL', 'N/A'];
    const first = await runMaskingPipeline(files, config1);
    expect(first.report.integrity.status).toBe('PASS');
    expect(first.report.maskingReview.status).toBe('BLOCKED');
    expect(first.report.maskingReview.requiresAcknowledgment).toBe(true);
    expect(first.report.exportAllowed).toBe(false);
    expect(first.outputs).toEqual([]);

    // Pass 2: bind separate acknowledgments to the exact runFingerprint
    const config2 = createDefaultConfig();
    config2.nullTokens = ['', 'NULL', 'N/A'];
    config2.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: true,
      boundRunFingerprint: first.approvalBinding.runFingerprint,
    };
    const res = await runMaskingPipeline(files, config2);

    const { report, outputs } = res;
    expect(report.integrity.status).toBe('PASS');
    expect(report.integrity.failures).toEqual([]);
    expect(report.maskingReview.status).toBe('REVIEW_REQUIRED');
    expect(report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(report.maskingReview.pendingAcknowledgments).toEqual([]);
    expect(report.exportAllowed).toBe(true);

    // Row counts preserved across all 3 tables
    expect(report.totalSourceRows).toBe(14);
    expect(report.totalMaskedRows).toBe(14);

    // Dropped & redacted columns
    const custOut = outputs.find((o) => o.name === 'customers')!;
    expect(custOut.csvText.split('\n')[0]).not.toContain('phone');
    expect(custOut.csvText).toContain('[REDACTED_NAME]');
    expect(custOut.csvText).toContain('[REDACTED_EMAIL]');
    expect(custOut.csvText).not.toContain('a@example.invalid');
    expect(custOut.csvText).not.toContain('+00-1');

    // Duplicate PK preserved & flagged (no NEW duplicates created)
    const custTbl = report.tables.find((t) => t.tableLabel === 'table_1')!;
    expect(custTbl.sourceDuplicatePrimaryKeyGroups).toBe(1);
    expect(custTbl.maskedDuplicatePrimaryKeyGroups).toBe(1);
    expect(custTbl.newDuplicatePrimaryKeyGroups).toBe(0);
    expect(custTbl.sourceNullPrimaryKeys).toBe(1);
    expect(custTbl.maskedNullPrimaryKeys).toBe(1);

    // Formula neutralization: =SUM, +CMD, -1+1, @HYPERLINK neutralized; -12.50 preserved
    const ordOut = outputs.find((o) => o.name === 'orders')!;
    expect(ordOut.csvText).toContain(',-12.50,');
    expect(ordOut.csvText).toContain("'-1+1");
    expect(custTbl.remainingFormulaLikeCells).toBe(0);

    // Relationships preserved exactly & orphans remain orphans (rel_1 = orders_to_customers, rel_3 = tickets_to_orders)
    const ordRel = report.relationships.find((r) => r.relationshipLabel === 'rel_1')!;
    expect(ordRel.matchedReferencesSource).toBe(4);
    expect(ordRel.matchedReferencesMasked).toBe(4);
    expect(ordRel.preExistingUnmatchedSource).toBe(1);
    expect(ordRel.unmatchedMasked).toBe(1);
    expect(ordRel.nullOrEmptyFksSource).toBe(1);
    expect(ordRel.newBrokenRelationships).toBe(0);
    expect(ordRel.falselyMergedOrphans).toBe(0);

    const tktOrdRel = report.relationships.find((r) => r.relationshipLabel === 'rel_3')!;
    expect(tktOrdRel.matchedReferencesSource).toBe(1);
    expect(tktOrdRel.matchedReferencesMasked).toBe(1);
    expect(tktOrdRel.preExistingUnmatchedSource).toBe(1);
    expect(tktOrdRel.nullOrEmptyFksSource).toBe(1);
    expect(tktOrdRel.newBrokenRelationships).toBe(0);

    // Domain isolation holds for overlapping raw IDs ("00001", "00100")
    expect(report.domainIsolation.length).toBeGreaterThan(0);
    for (const iso of report.domainIsolation) {
      expect(iso.isolated).toBe(true);
      expect(iso.overlappingMaskedValuesCount).toBe(0);
    }

    // Residual ID leaks in free-text columns classified as heuristic/ambiguous
    expect(report.residuals.confirmed.exactInIdColumns).toBe(0);
    expect(report.residuals.heuristicAmbiguous.numericInOtherColumns).toBeGreaterThanOrEqual(2);
  });

  it('handles output identifier collisions end-to-end without breaking or merging relationships', async () => {
    const customersCsv = 'customer_id,full_name,email,phone,country,tier,notes\n00001,A,a@x,1,US,free,ok\n00002,B,b@x,2,US,free,ok\n00003,C,c@x,3,US,free,ok\n';
    const ordersCsv = 'order_id,customer_id,amount,currency,status,created_at,shipping_note\n10,00001,1,USD,paid,2026-01-01,ok\n11,00002,2,USD,paid,2026-01-01,ok\n12,99999,3,USD,paid,2026-01-01,orphan\n';
    const ticketsCsv = 'ticket_id,customer_id,order_id,subject,body,priority,external_ref\n100,00003,10,s,b,low,00001\n';

    const collidingDigest = async (msg: Uint8Array): Promise<Uint8Array> => {
      const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
      const attempt = view.getUint32(msg.byteLength - 4, false);
      if (attempt === 0) return new Uint8Array([0xde, 0xad]);
      let h = 0x811c9dc5;
      for (const b of msg) {
        h ^= b;
        h = Math.imul(h, 0x01000193);
      }
      return new Uint8Array([(h >>> 24) & 0xff, (h >>> 16) & 0xff, (h >>> 8) & 0xff, h & 0xff]);
    };

    const files = [
      makeFile('customers', 'customers.csv', customersCsv),
      makeFile('orders', 'orders.csv', ordersCsv),
      makeFile('support_tickets', 'support_tickets.csv', ticketsCsv),
    ];

    const config1 = createDefaultConfig();
    config1.digestHexLength = 4;
    const pass1 = await runMaskingPipeline(files, config1, { customDigestForTest: collidingDigest });

    const config2 = createDefaultConfig();
    config2.digestHexLength = 4;
    config2.acknowledgments = {
      duplicatePrimaryKeys: false,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: false,
      boundRunFingerprint: pass1.approvalBinding.runFingerprint,
    };
    const res = await runMaskingPipeline(files, config2, { customDigestForTest: collidingDigest });

    expect(res.report.integrity.status).toBe('PASS');
    expect(res.report.exportAllowed).toBe(true);
    expect(res.report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(res.report.collisions.totalCollisionsResolved).toBeGreaterThan(0);
    expect(res.report.collisions.totalUnresolvedCollisions).toBe(0);
    for (const rel of res.report.relationships) {
      expect(rel.newBrokenRelationships).toBe(0);
      expect(rel.falselyMergedOrphans).toBe(0);
    }
    for (const tbl of res.report.tables) {
      expect(tbl.newDuplicatePrimaryKeyGroups).toBe(0);
    }
  });

  it('passes full 50,000-row synthetic fixture with zero broken relationships and bound acknowledgments', async () => {
    const fixturesDir = join(__dirname, '..', 'fixtures');
    if (!existsSync(join(fixturesDir, 'customers.csv'))) {
      throw new Error('50k fixtures missing; run npm run generate:fixtures first.');
    }

    const cust = readFileSync(join(fixturesDir, 'customers.csv'));
    const ord = readFileSync(join(fixturesDir, 'orders.csv'));
    const tkt = readFileSync(join(fixturesDir, 'support_tickets.csv'));
    const manifest = JSON.parse(readFileSync(join(fixturesDir, 'manifest.json'), 'utf8'));
    const toBuf = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

    const files = [
      { tableName: 'customers', fileName: 'customers.csv', mimeType: 'text/csv', buffer: toBuf(cust) },
      { tableName: 'orders', fileName: 'orders.csv', mimeType: 'text/csv', buffer: toBuf(ord) },
      { tableName: 'support_tickets', fileName: 'support_tickets.csv', mimeType: 'text/csv', buffer: toBuf(tkt) },
    ];

    const config1 = createDefaultConfig();
    config1.nullTokens = ['', 'NULL', 'N/A'];
    const pass1 = await runMaskingPipeline(files, config1);
    expect(pass1.report.exportAllowed).toBe(false);
    expect(pass1.report.maskingReview.requiresAcknowledgment).toBe(true);
    expect(pass1.outputs).toEqual([]);

    const config2 = createDefaultConfig();
    config2.nullTokens = ['', 'NULL', 'N/A'];
    config2.acknowledgments = {
      duplicatePrimaryKeys: true,
      unreviewedRetainedFreeText: true,
      ambiguousResiduals: true,
      boundRunFingerprint: pass1.approvalBinding.runFingerprint,
    };
    const res = await runMaskingPipeline(files, config2);

    expect(res.report.integrity.status).toBe('PASS');
    expect(res.report.exportAllowed).toBe(true);
    expect(res.report.maskingReview.requiresAcknowledgment).toBe(false);
    expect(res.report.maskingReview.pendingAcknowledgments).toEqual([]);
    expect(res.report.crypto.effectiveBits).toBe(128);
    expect(res.report.totalSourceRows).toBe(50_000);
    expect(res.report.totalMaskedRows).toBe(50_000);

    for (const rel of res.report.relationships) {
      expect(rel.allOriginallyMatchedPreserved).toBe(true);
      expect(rel.newBrokenRelationships).toBe(0);
      expect(rel.falselyMergedOrphans).toBe(0);
    }

    const custTbl = res.report.tables.find((t) => t.tableLabel === 'table_1')!;
    expect(custTbl.sourceDuplicatePrimaryKeyGroups).toBe(manifest.tables.customers.duplicatePkGroupsInjected);
    expect(custTbl.newDuplicatePrimaryKeyGroups).toBe(0);
    expect(custTbl.sourceNullPrimaryKeys).toBe(manifest.tables.customers.nullPkRowsInjected);
    expect(custTbl.remainingFormulaLikeCells).toBe(0);

    const ordRel = res.report.relationships.find((r) => r.relationshipLabel === 'rel_1')!;
    expect(ordRel.preExistingUnmatchedSource).toBe(manifest.tables.orders.orphanCustomerFksInjected);
    expect(ordRel.nullOrEmptyFksSource).toBe(manifest.tables.orders.nullOrEmptyCustomerFksInjected);

    expect(res.report.residuals.confirmed.exactInIdColumns).toBe(0);
    expect(res.report.residuals.heuristicAmbiguous.numericInOtherColumns).toBeGreaterThanOrEqual(
      manifest.tables.customers.deliberateResidualIdLeaksInNotes +
        manifest.tables.support_tickets.deliberateResidualIdLeaksInBody
    );

    console.log(
      '[Vitest 50k Node Reference]',
      JSON.stringify({
        totalMs: res.report.timingMs.total,
        digestBits: res.report.crypto.effectiveBits,
        confirmedResiduals: res.report.residuals.confirmed.total,
        ambiguousNumericResiduals: res.report.residuals.heuristicAmbiguous.total,
        exportAllowed: res.report.exportAllowed,
        requiresAcknowledgment: res.report.maskingReview.requiresAcknowledgment,
        nodeHeapAfterMiB: res.report.memoryAfter.usedJSHeapBytes
          ? Number((res.report.memoryAfter.usedJSHeapBytes / (1024 * 1024)).toFixed(2))
          : null,
      })
    );
  });
});
