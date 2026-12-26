import { describe, expect, it } from 'vitest';
import { DEFAULT_PARSER_LIMITS, parseCsvString } from '../src/csv/parser';
import { runMaskingPipeline } from '../src/engine/pipeline';
import {
  buildRelationshipId,
  createTableScopedDomain,
  enforceLinkedDomains,
  formatDomainDisplay,
  inferColumnActions,
  resetUnlinkedColumnDomain,
  validateRelationshipCandidate,
  type ManagedRelationship,
} from '../src/engine/relationships';
import { createDefaultConfig } from '../src/engine/schema';
import type { WorkerInputFile } from '../src/types';

function makeFile(tableName: string, csv: string): WorkerInputFile {
  const bytes = new TextEncoder().encode(csv);
  return {
    tableName,
    fileName: `${tableName}.csv`,
    mimeType: 'text/csv',
    buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe('Phase 3 Step 1 security & lifecycle regressions', () => {
  it('gates ALL unreviewed retained columns independently of the freeText flag', async () => {
    const config = createDefaultConfig();
    // Explicitly flip freeText=false while keeping reviewed=false (simulates unchecking freeText or switching Drop/Redact -> Retain)
    config.schema.tables[0]!.columns.notes = { kind: 'retain', freeText: false, reviewed: false };
    config.schema.tables[1]!.columns.shipping_note = { kind: 'retain', freeText: false, reviewed: true };
    config.schema.tables[2]!.columns.subject = { kind: 'retain', freeText: false, reviewed: true };
    config.schema.tables[2]!.columns.body = { kind: 'retain', freeText: false, reviewed: true };

    const files = [
      makeFile('customers', 'customer_id,full_name,email,phone,country,tier,notes\nC1,A,a@x,1,US,pro,unreviewed_value\n'),
      makeFile('orders', 'order_id,customer_id,amount,currency,status,created_at,shipping_note\nO1,C1,10,USD,paid,2026-01-01,ok\n'),
      makeFile('support_tickets', 'ticket_id,customer_id,order_id,subject,body,priority,external_ref\nT1,C1,O1,ok,ok,low,E1\n'),
    ];

    const blocked = await runMaskingPipeline(files, config);
    expect(blocked.report.integrity.status).toBe('PASS');
    expect(blocked.report.maskingReview.status).toBe('BLOCKED');
    expect(blocked.report.maskingReview.required.unreviewedRetainedFreeText).toBe(true);
    expect(blocked.report.maskingReview.pendingAcknowledgments).toEqual(['unreviewedRetainedFreeText']);
    expect(blocked.report.exportAllowed).toBe(false);
    expect(blocked.outputs).toEqual([]);

    // Once explicitly reviewed=true, gate clears cleanly!
    const reviewedConfig = structuredClone(config);
    reviewedConfig.schema.tables[0]!.columns.notes = { kind: 'retain', freeText: false, reviewed: true };
    const cleared = await runMaskingPipeline(files, reviewedConfig);
    expect(cleared.report.maskingReview.required.unreviewedRetainedFreeText).toBe(false);
    expect(cleared.report.maskingReview.status).toBe('CLEAR');
    expect(cleared.report.exportAllowed).toBe(true);
  });

  it('produces collision-safe injective default domains for sales-west vs sales_west and Sales vs sales', async () => {
    const d1 = createTableScopedDomain('sales-west', 'id');
    const d2 = createTableScopedDomain('sales_west', 'id');
    const d3 = createTableScopedDomain('Sales', 'id');
    const d4 = createTableScopedDomain('sales', 'id');
    const d5 = createTableScopedDomain('üñîçødê', 'id');

    expect(new Set([d1, d2, d3, d4, d5]).size).toBe(5);
    expect(formatDomainDisplay(d1)).toBe('sales-west.id');
    expect(formatDomainDisplay(d2)).toBe('sales_west.id');
    expect(formatDomainDisplay(d3)).toBe('Sales.id');
    expect(formatDomainDisplay(d4)).toBe('sales.id');
    expect(formatDomainDisplay(d5)).toBe('üñîçødê.id');

    // Verify zero masked overlap end-to-end when tables share identical raw ID "1001"
    const tWestDash = parseCsvString('id,note\n1001,a\n', { tableName: 'sales-west', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const tWestUnder = parseCsvString('id,note\n1001,b\n', { tableName: 'sales_west', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const tCap = parseCsvString('id,note\n1001,c\n', { tableName: 'Sales', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const tLow = parseCsvString('id,note\n1001,d\n', { tableName: 'sales', limits: DEFAULT_PARSER_LIMITS, strict: true });

    const cfg = createDefaultConfig();
    cfg.schema.tables = [
      { name: 'sales-west', fileName: 'a.csv', primaryKey: 'id', columns: inferColumnActions(tWestDash, 'id') },
      { name: 'sales_west', fileName: 'b.csv', primaryKey: 'id', columns: inferColumnActions(tWestUnder, 'id') },
      { name: 'Sales', fileName: 'c.csv', primaryKey: 'id', columns: inferColumnActions(tCap, 'id') },
      { name: 'sales', fileName: 'd.csv', primaryKey: 'id', columns: inferColumnActions(tLow, 'id') },
    ];
    cfg.schema.relationships = [];

    const res = await runMaskingPipeline(
      [
        makeFile('sales-west', 'id,note\n1001,a\n'),
        makeFile('sales_west', 'id,note\n1001,b\n'),
        makeFile('Sales', 'id,note\n1001,c\n'),
        makeFile('sales', 'id,note\n1001,d\n'),
      ],
      cfg
    );
    expect(res.report.domainIsolation.length).toBe(6);
    for (const pair of res.report.domainIsolation) {
      expect(pair.isolated).toBe(true);
      expect(pair.overlappingMaskedValuesCount).toBe(0);
    }
  });

  it('prevents stale shared domains on unconfirm/remove, prevents aliasing IDs, revalidates on reconfirm, and preserves custom domains', () => {
    // Relationship identity cannot alias across dots/arrows
    const rId1 = buildRelationshipId('a.b', 'c', 'd', 'e');
    const rId2 = buildRelationshipId('a', 'b.c', 'd', 'e');
    expect(rId1).not.toBe(rId2);

    const tCust = parseCsvString('customer_id,note\n1,a\n', { tableName: 'customers', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const tOrd = parseCsvString('order_id,customer_id,alt_id\n10,1,1\n', { tableName: 'orders', limits: DEFAULT_PARSER_LIMITS, strict: true });
    const cols = {
      customers: inferColumnActions(tCust, 'customer_id'),
      orders: inferColumnActions(tOrd, 'order_id'),
    };
    const sharedDomain = 'custom_enterprise_id';
    const rel: ManagedRelationship = {
      id: buildRelationshipId('orders', 'customer_id', 'customers', 'customer_id'),
      name: 'link_1',
      fromTable: 'orders',
      fromColumn: 'customer_id',
      toTable: 'customers',
      toColumn: 'customer_id',
      domain: sharedDomain,
      confirmed: true,
      source: 'manual',
    };

    // Intentional custom domain preserved when enforcing links
    enforceLinkedDomains(cols, [rel]);
    expect(cols.orders.customer_id?.kind === 'pseudonymize' && cols.orders.customer_id.domain).toBe(sharedDomain);
    expect(cols.customers.customer_id?.kind === 'pseudonymize' && cols.customers.customer_id.domain).toBe(sharedDomain);

    // Unconfirm -> stale shared domain cleared from FK column
    const unconfirmed = [{ ...rel, confirmed: false }];
    resetUnlinkedColumnDomain(cols, unconfirmed, 'orders', 'customer_id');
    expect(cols.orders.customer_id?.kind === 'pseudonymize' && cols.orders.customer_id.domain).not.toBe(sharedDomain);

    // Revalidate before reconfirmation catches PK change!
    const pkChangedCheck = validateRelationshipCandidate(
      'orders',
      'customer_id',
      'customers',
      'customer_id',
      sharedDomain,
      { customers: 'note', orders: 'order_id' }, // customer_id is no longer PK
      unconfirmed,
      rel.id
    );
    expect(pkChangedCheck.ok).toBe(false);
    expect(pkChangedCheck.code).toBe('TARGET_NOT_PK');

    // Atomic enforceLinkedDomains makes zero partial writes if second link conflicts!
    const snap = structuredClone(cols);
    expect(() =>
      enforceLinkedDomains(cols, [
        { ...rel, confirmed: true, domain: 'dom_alpha' },
        {
          id: buildRelationshipId('orders', 'customer_id', 'other', 'pk'),
          name: 'link_bad',
          fromTable: 'orders',
          fromColumn: 'customer_id',
          toTable: 'other',
          toColumn: 'pk',
          domain: 'dom_beta',
          confirmed: true,
          source: 'manual',
        },
      ])
    ).toThrow(/Conflicting domains/);
    expect(cols).toEqual(snap);
  });
});
