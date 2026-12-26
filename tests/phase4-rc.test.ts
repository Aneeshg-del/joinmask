import { describe, expect, it } from 'vitest';
import { DEFAULT_PARSER_LIMITS, parseCsvString } from '../src/csv/parser';
import { runMaskingPipeline } from '../src/engine/pipeline';
import {
  buildRelationshipId,
  createTableScopedDomain,
  inferColumnActions,
  renameTableInSchemaState,
  type ManagedRelationship,
} from '../src/engine/relationships';
import { createDefaultConfig, SchemaValidationError } from '../src/engine/schema';
import type { ColumnAction, WorkerInputFile } from '../src/types';

function makeFile(tableName: string, csv: string): WorkerInputFile {
  const bytes = new TextEncoder().encode(csv);
  return {
    tableName,
    fileName: `${tableName}.csv`,
    mimeType: 'text/csv',
    buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe('Phase 4 release-candidate correctness regressions', () => {
  it('renames table A -> B, imports new table A with identical source IDs, and keeps pseudonyms independent unless linked', async () => {
    const parsedA = parseCsvString('id,note\n1001,first\n1002,second\n', {
      tableName: 'A',
      limits: DEFAULT_PARSER_LIMITS,
      strict: true,
    });
    const parsedChild = parseCsvString('cid,a_id\n1,1001\n2,1002\n', {
      tableName: 'child',
      limits: DEFAULT_PARSER_LIMITS,
      strict: true,
    });

    const primaryKeys: Record<string, string> = { A: 'id', child: 'cid' };
    const columns: Record<string, Record<string, ColumnAction>> = {
      A: inferColumnActions(parsedA, 'id'),
      child: inferColumnActions(parsedChild, 'cid'),
    };
    const origADomain = columns.A!.id!.kind === 'pseudonymize' ? columns.A!.id!.domain : '';
    columns.child!.a_id = { kind: 'pseudonymize', domain: origADomain, prefix: 'a_' };

    const rels: ManagedRelationship[] = [
      {
        id: buildRelationshipId('child', 'a_id', 'A', 'id'),
        name: 'child_to_A',
        fromTable: 'child',
        fromColumn: 'a_id',
        toTable: 'A',
        toColumn: 'id',
        domain: origADomain,
        confirmed: true,
        source: 'manual',
      },
    ];

    // Rename A -> B: auto-scoped domain owned by A must migrate to B (and linked FK child.a_id must follow!)
    const updatedRels = renameTableInSchemaState('A', 'B', primaryKeys, columns, rels);
    expect(primaryKeys.B).toBe('id');
    expect(primaryKeys.A).toBeUndefined();
    const bDomain = columns.B!.id!.kind === 'pseudonymize' ? columns.B!.id!.domain : '';
    const childFkDomain = columns.child!.a_id!.kind === 'pseudonymize' ? columns.child!.a_id!.domain : '';
    expect(bDomain).toBe(createTableScopedDomain('B', 'id'));
    expect(childFkDomain).toBe(bDomain);
    expect(updatedRels[0]!.toTable).toBe('B');
    expect(updatedRels[0]!.domain).toBe(bDomain);

    // Import a brand-new table named A with identical raw IDs "1001", "1002"
    const newParsedA = parseCsvString('id,note\n1001,newA\n1002,newA2\n', {
      tableName: 'A',
      limits: DEFAULT_PARSER_LIMITS,
      strict: true,
    });
    primaryKeys.A = 'id';
    columns.A = inferColumnActions(newParsedA, 'id');
    const newADomain = columns.A.id!.kind === 'pseudonymize' ? columns.A.id!.domain : '';
    expect(newADomain).not.toBe(bDomain);

    // End-to-end verification: zero overlap between renamed B.id and newly imported A.id; child->B joins intact!
    const cfg = createDefaultConfig();
    cfg.schema.tables = [
      { name: 'B', fileName: 'B.csv', primaryKey: 'id', columns: columns.B! },
      { name: 'A', fileName: 'A.csv', primaryKey: 'id', columns: columns.A! },
      { name: 'child', fileName: 'child.csv', primaryKey: 'cid', columns: columns.child! },
    ];
    cfg.schema.relationships = updatedRels.map((r) => ({
      name: r.name,
      fromTable: r.fromTable,
      fromColumn: r.fromColumn,
      toTable: r.toTable,
      toColumn: r.toColumn,
      domain: r.domain,
    }));

    const res = await runMaskingPipeline(
      [
        makeFile('B', 'id,note\n1001,first\n1002,second\n'),
        makeFile('A', 'id,note\n1001,newA\n1002,newA2\n'),
        makeFile('child', 'cid,a_id\n1,1001\n2,1002\n'),
      ],
      cfg
    );
    expect(res.report.integrity.status).toBe('PASS');
    expect(res.report.relationships[0]!.matchedReferencesMasked).toBe(2);
    expect(res.report.relationships[0]!.newBrokenRelationships).toBe(0);
    for (const pair of res.report.domainIsolation) {
      expect(pair.isolated).toBe(true);
      expect(pair.overlappingMaskedValuesCount).toBe(0);
    }
  });

  it('preserves deliberately configured custom domains when renaming a table', () => {
    const primaryKeys: Record<string, string> = { A: 'id' };
    const columns: Record<string, Record<string, ColumnAction>> = {
      A: { id: { kind: 'pseudonymize', domain: 'my_custom_enterprise_id', prefix: 'ent_' } },
    };
    const rels: ManagedRelationship[] = [
      {
        id: buildRelationshipId('other', 'aid', 'A', 'id'),
        name: 'custom_link',
        fromTable: 'other',
        fromColumn: 'aid',
        toTable: 'A',
        toColumn: 'id',
        domain: 'my_custom_enterprise_id',
        confirmed: true,
        source: 'manual',
      },
    ];
    const updated = renameTableInSchemaState('A', 'B', primaryKeys, columns, rels);
    expect(columns.B!.id).toEqual({ kind: 'pseudonymize', domain: 'my_custom_enterprise_id', prefix: 'ent_' });
    expect(updated[0]!.domain).toBe('my_custom_enterprise_id');
    expect(updated[0]!.toTable).toBe('B');
  });

  it('fails closed on unsafe formula-like CSV headers when protective formulaGuard is enabled', async () => {
    const cfg = createDefaultConfig();
    cfg.schema.tables = [
      {
        name: 'orders',
        fileName: 'orders.csv',
        primaryKey: 'order_id',
        columns: {
          order_id: { kind: 'pseudonymize', domain: 'order_id', prefix: 'ord_' },
          '=CMD|calc': { kind: 'retain', freeText: false, reviewed: true },
        },
      },
    ];
    cfg.schema.relationships = [];

    await expect(
      runMaskingPipeline([makeFile('orders', 'order_id,=CMD|calc\nO1,10\n')], cfg)
    ).rejects.toThrow(SchemaValidationError);

    // Dropping the unsafe header column allows safe export!
    cfg.schema.tables[0]!.columns['=CMD|calc'] = { kind: 'drop' };
    const safeRes = await runMaskingPipeline([makeFile('orders', 'order_id,=CMD|calc\nO1,10\n')], cfg);
    expect(safeRes.report.integrity.status).toBe('PASS');
    expect(safeRes.report.exportAllowed).toBe(true);
    expect(safeRes.outputs[0]!.csvText.split('\n')[0]).toBe('order_id');
  });
});
