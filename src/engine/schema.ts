import { DEFAULT_PARSER_LIMITS } from '../csv/parser';
import { isFormulaLikeValue } from '../csv/serializer';
import type { MaskingConfig, TableSchema } from '../types';

export const DEFAULT_CUSTOMERS_SCHEMA: TableSchema = {
  name: 'customers',
  fileName: 'customers.csv',
  primaryKey: 'customer_id',
  columns: {
    customer_id: { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cust_' },
    full_name: { kind: 'redact', replacement: '[REDACTED_NAME]' },
    email: { kind: 'redact', replacement: '[REDACTED_EMAIL]' },
    phone: { kind: 'drop' },
    country: { kind: 'retain', freeText: false, reviewed: true },
    tier: { kind: 'retain', freeText: false, reviewed: true },
    notes: { kind: 'retain', freeText: true, reviewed: false },
  },
};

export const DEFAULT_ORDERS_SCHEMA: TableSchema = {
  name: 'orders',
  fileName: 'orders.csv',
  primaryKey: 'order_id',
  columns: {
    order_id: { kind: 'pseudonymize', domain: 'order_id', prefix: 'ord_' },
    customer_id: { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cust_' },
    amount: { kind: 'retain', freeText: false, reviewed: true },
    currency: { kind: 'retain', freeText: false, reviewed: true },
    status: { kind: 'retain', freeText: false, reviewed: true },
    created_at: { kind: 'retain', freeText: false, reviewed: true },
    shipping_note: { kind: 'retain', freeText: true, reviewed: false },
  },
};

export const DEFAULT_TICKETS_SCHEMA: TableSchema = {
  name: 'support_tickets',
  fileName: 'support_tickets.csv',
  primaryKey: 'ticket_id',
  columns: {
    ticket_id: { kind: 'pseudonymize', domain: 'ticket_id', prefix: 'tkt_' },
    customer_id: { kind: 'pseudonymize', domain: 'customer_id', prefix: 'cust_' },
    order_id: { kind: 'pseudonymize', domain: 'order_id', prefix: 'ord_' },
    subject: { kind: 'retain', freeText: true, reviewed: false },
    body: { kind: 'retain', freeText: true, reviewed: false },
    priority: { kind: 'retain', freeText: false, reviewed: true },
    external_ref: { kind: 'pseudonymize', domain: 'external_ref', prefix: 'ext_' },
  },
};

export function createDefaultConfig(): Omit<MaskingConfig, 'testKeyBytes'> {
  return {
    schema: {
      tables: [DEFAULT_CUSTOMERS_SCHEMA, DEFAULT_ORDERS_SCHEMA, DEFAULT_TICKETS_SCHEMA],
      relationships: [
        {
          name: 'orders_to_customers',
          fromTable: 'orders',
          fromColumn: 'customer_id',
          toTable: 'customers',
          toColumn: 'customer_id',
          domain: 'customer_id',
        },
        {
          name: 'tickets_to_customers',
          fromTable: 'support_tickets',
          fromColumn: 'customer_id',
          toTable: 'customers',
          toColumn: 'customer_id',
          domain: 'customer_id',
        },
        {
          name: 'tickets_to_orders',
          fromTable: 'support_tickets',
          fromColumn: 'order_id',
          toTable: 'orders',
          toColumn: 'order_id',
          domain: 'order_id',
        },
      ],
    },
    limits: { ...DEFAULT_PARSER_LIMITS },
    // Explicit default: ONLY empty string is treated as null.
    // Literal identifiers like "NA", "N/A", or "NULL" are pseudonymized unless explicitly declared here.
    nullTokens: [''],
    digestHexLength: 32, // 128-bit truncated HMAC-SHA256 output (default hardened in Phase 1A)
    maxCollisionAttempts: 1024,
    formulaGuard: 'prefix_apostrophe',
    allowSignedNumericLiterals: true,
    residualSubstringMinLength: 5,
    residualNumericAmbiguousMaxLength: 7,
    acknowledgments: {
      duplicatePrimaryKeys: false,
      unreviewedRetainedFreeText: false,
      ambiguousResiduals: false,
    },
    maxReportSamples: 25,
    strictCsv: true,
  };
}

export class SchemaValidationError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SchemaValidationError';
    this.code = code;
  }
}

const SAFE_TABLE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Produces a sanitized export filename derived exclusively from the validated table name,
 * never echoing original user filenames or absolute paths.
 */
export function buildSafeExportFileName(tableName: string): string {
  const safe = tableName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'table';
  return `masked_${safe}.csv`;
}

export function validateSchema(
  config: Omit<MaskingConfig, 'testKeyBytes'>,
  parsedHeadersByTable: Map<string, string[]>
): void {
  const tableMap = new Map<string, TableSchema>();

  for (const table of config.schema.tables) {
    if (!SAFE_TABLE_NAME_RE.test(table.name)) {
      throw new SchemaValidationError(
        'UNSAFE_TABLE_NAME',
        `Declared table name "${table.name}" must match ${SAFE_TABLE_NAME_RE.source} to avoid unsafe export filenames.`
      );
    }
    if (tableMap.has(table.name)) {
      throw new SchemaValidationError('DUPLICATE_TABLE', `Duplicate table declaration: "${table.name}".`);
    }
    const headers = parsedHeadersByTable.get(table.name);
    if (!headers) {
      throw new SchemaValidationError('MISSING_TABLE_FILE', `Missing CSV input for declared table "${table.name}".`);
    }
    const headerSet = new Set(headers);
    if (!headerSet.has(table.primaryKey)) {
      throw new SchemaValidationError(
        'MISSING_PRIMARY_KEY',
        `Table "${table.name}" declares primaryKey "${table.primaryKey}", which is not in CSV headers.`
      );
    }
    // Fail-closed: reject unsafe spreadsheet formula triggers in CSV headers when protective mode is enabled.
    const protectiveFormulaMode = config.formulaGuard === 'prefix_apostrophe' || config.formulaGuard === 'redact';
    for (let i = 0; i < headers.length; i++) {
      const h = headers[i]!;
      const colAction = Object.prototype.hasOwnProperty.call(table.columns, h) ? table.columns[h] : undefined;
      if (!colAction) {
        throw new SchemaValidationError(
          'MISSING_COLUMN_RULE',
          `Table "${table.name}" column "${h}" has no explicit retain/drop/redact/pseudonymize rule.`
        );
      }
      if (protectiveFormulaMode && colAction.kind !== 'drop' && isFormulaLikeValue(h, false)) {
        throw new SchemaValidationError(
          'UNSAFE_CSV_HEADER',
          `Table "${table.name}" output header at column index ${i} starts with a spreadsheet formula trigger. Drop the column or sanitize the header before exporting under formulaGuard="${config.formulaGuard}".`
        );
      }
    }
    for (const colName of Object.keys(table.columns)) {
      if (!headerSet.has(colName)) {
        throw new SchemaValidationError(
          'UNKNOWN_COLUMN_RULE',
          `Table "${table.name}" declares rule for column "${colName}", which is not in CSV headers.`
        );
      }
    }
    const pkAction = table.columns[table.primaryKey];
    if (pkAction?.kind !== 'pseudonymize') {
      throw new SchemaValidationError(
        'INVALID_PRIMARY_KEY_ACTION',
        `Table "${table.name}" primary key column "${table.primaryKey}" must use kind="pseudonymize".`
      );
    }
    tableMap.set(table.name, table);
  }

  // Ensure every domain uses a single consistent, formula-safe prefix across all tables/columns
  const domainPrefixMap = new Map<string, string>();
  for (const table of config.schema.tables) {
    for (const [colName, action] of Object.entries(table.columns)) {
      if (action.kind !== 'pseudonymize') continue;
      const effectivePrefix =
        action.prefix ?? `${action.domain.replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'id'}_`;
      if (isFormulaLikeValue(effectivePrefix, false)) {
        throw new SchemaValidationError(
          'UNSAFE_DOMAIN_PREFIX',
          `Domain "${action.domain}" prefix on ${table.name}.${colName} starts with a spreadsheet formula trigger character.`
        );
      }
      const existing = domainPrefixMap.get(action.domain);
      if (existing !== undefined && existing !== effectivePrefix) {
        throw new SchemaValidationError(
          'INCONSISTENT_DOMAIN_PREFIX',
          `Inconsistent prefix for domain "${action.domain}" on ${table.name}.${colName}: "${effectivePrefix}" vs "${existing}".`
        );
      }
      domainPrefixMap.set(action.domain, effectivePrefix);
    }
  }

  // Validate explicit PK/FK relationships
    for (const rel of config.schema.relationships) {
    const fromTable = tableMap.get(rel.fromTable);
    const toTable = tableMap.get(rel.toTable);
    if (!fromTable) {
      throw new SchemaValidationError('UNKNOWN_TABLE', `Relationship "${rel.name}" references unknown fromTable "${rel.fromTable}".`);
    }
    if (!toTable) {
      throw new SchemaValidationError('UNKNOWN_TABLE', `Relationship "${rel.name}" references unknown toTable "${rel.toTable}".`);
    }
    const fromAction = Object.prototype.hasOwnProperty.call(fromTable.columns, rel.fromColumn)
      ? fromTable.columns[rel.fromColumn]
      : undefined;
    const toAction = Object.prototype.hasOwnProperty.call(toTable.columns, rel.toColumn)
      ? toTable.columns[rel.toColumn]
      : undefined;
    if (!fromAction || fromAction.kind !== 'pseudonymize') {
      throw new SchemaValidationError(
        'INVALID_FK_ACTION',
        `Relationship "${rel.name}" requires ${rel.fromTable}.${rel.fromColumn} to have kind="pseudonymize".`
      );
    }
    if (!toAction || toAction.kind !== 'pseudonymize') {
      throw new SchemaValidationError(
        'INVALID_PK_ACTION',
        `Relationship "${rel.name}" requires ${rel.toTable}.${rel.toColumn} to have kind="pseudonymize".`
      );
    }
    if (fromAction.domain !== rel.domain || toAction.domain !== rel.domain) {
      throw new SchemaValidationError(
        'DOMAIN_MISMATCH',
        `Relationship "${rel.name}" domain mismatch: expected "${rel.domain}", got from="${fromAction.domain}", to="${toAction.domain}".`
      );
    }
  }
}
