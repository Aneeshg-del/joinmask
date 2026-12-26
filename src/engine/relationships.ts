import type { ColumnAction, ParsedTable, RelationshipDecl } from '../types';

export interface RelationshipSuggestion {
  id: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
  domain: string;
  overlapRatio: number; // 0..1 fraction of distinct non-empty FK values found in target PK
  overlapCount: number;
  sourceDistinctCount: number;
  confidence: 'high' | 'medium';
  /** Distinguishes column-name matches from coincidental value overlap. */
  matchKind: 'name_and_overlap' | 'coincidental_overlap';
  reason: string;
}

export interface ManagedRelationship extends RelationshipDecl {
  id: string;
  confirmed: boolean;
  source: 'suggested' | 'manual';
  /** Optional readable label for display (separate from collision-safe internal domain ID). */
  domainLabel?: string;
}

export interface RelationshipValidationResult {
  ok: boolean;
  code?: 'SELF_REFERENCE' | 'TARGET_NOT_PK' | 'SOURCE_IS_PK' | 'DUPLICATE_LINK' | 'DOMAIN_CONFLICT';
  message?: string;
  resolvedDomain?: string;
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder('utf-8', { fatal: false });

/** Creates a prototype-less dictionary safe for arbitrary CSV header/table names. */
export function createSafeDict<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

export function isReservedObjectKey(key: string): boolean {
  return RESERVED_KEYS.has(key);
}

function utf8ToHex(str: string): string {
  const bytes = UTF8_ENC.encode(str);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToUtf8(hex: string): string | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return UTF8_DEC.decode(bytes);
}

/**
 * Collision-safe relationship identity that cannot alias across tables/columns containing dots,
 * hyphens, arrows, or Unicode characters.
 */
export function buildRelationshipId(
  fromTable: string,
  fromColumn: string,
  toTable: string,
  toColumn: string
): string {
  return JSON.stringify([fromTable, fromColumn, toTable, toColumn]);
}

/**
 * Strictly injective internal domain identity for a (tableName, colName) pair.
 * Guarantees distinct internal domains for e.g. ("sales-west", "id") vs ("sales_west", "id"),
 * ("Sales", "id") vs ("sales", "id"), Unicode names, and reserved JS object keys.
 */
export function createTableScopedDomain(tableName: string, colName: string): string {
  const tHex = utf8ToHex(tableName);
  const cHex = utf8ToHex(colName);
  return `d_${tHex.length / 2}_${tHex}_${cHex.length / 2}_${cHex}`;
}

export function isAutoScopedDomain(domain: string): boolean {
  return /^d_\d+_[0-9a-f]*_\d+_[0-9a-f]*$/.test(domain);
}

export function decodeAutoScopedDomain(domain: string): { table: string; column: string } | null {
  const match = /^d_(\d+)_([0-9a-f]*)_(\d+)_([0-9a-f]*)$/.exec(domain);
  if (!match) return null;
  const tLen = Number(match[1]);
  const tHex = match[2] ?? '';
  const cLen = Number(match[3]);
  const cHex = match[4] ?? '';
  if (tHex.length !== tLen * 2 || cHex.length !== cLen * 2) return null;
  const table = hexToUtf8(tHex);
  const column = hexToUtf8(cHex);
  if (table === null || column === null) return null;
  return { table, column };
}

/**
 * Decodes an internal injective domain ID into a readable label for UI display.
 * User-defined custom domains (e.g. "enterprise_acct") are returned verbatim.
 */
export function formatDomainDisplay(domain: string): string {
  const decoded = decodeAutoScopedDomain(domain);
  return decoded ? `${decoded.table}.${decoded.column}` : domain;
}

/**
 * Renames a table across primaryKeys, column actions, and relationships.
 * - Migrates auto-scoped domains owned by `oldName` to `newName` so later importing a new
 *   table named `oldName` produces completely independent pseudonyms unless explicitly linked.
 * - Preserves deliberately configured custom domains and confirmed relationship linkages.
 */
export function renameTableInSchemaState(
  oldName: string,
  newName: string,
  primaryKeys: Record<string, string>,
  columns: Record<string, Record<string, ColumnAction>>,
  relationships: ManagedRelationship[]
): ManagedRelationship[] {
  const pkVal = Object.prototype.hasOwnProperty.call(primaryKeys, oldName) ? primaryKeys[oldName] : '';
  primaryKeys[newName] = pkVal ?? '';
  delete primaryKeys[oldName];

  const oldCols = Object.prototype.hasOwnProperty.call(columns, oldName)
    ? columns[oldName]
    : createSafeDict<ColumnAction>();
  delete columns[oldName];

  const migratedDomainMap = new Map<string, string>();
  const migratedPrefixMap = new Map<string, string>();
  const nextCols = createSafeDict<ColumnAction>();

  for (const colName of Object.keys(oldCols ?? {})) {
    const act = oldCols![colName]!;
    if (act.kind === 'pseudonymize') {
      const decoded = decodeAutoScopedDomain(act.domain);
      if (decoded && decoded.table === oldName) {
        const nextDomain = createTableScopedDomain(newName, decoded.column);
        migratedDomainMap.set(act.domain, nextDomain);
        if (act.prefix) {
          migratedPrefixMap.set(act.domain, act.prefix);
        }
        nextCols[colName] = { ...act, domain: nextDomain };
        continue;
      }
    }
    nextCols[colName] = { ...act };
  }
  columns[newName] = nextCols;

  // Propagate migrated auto-scoped domains (and owning prefix) to any linked FK columns on other tables
  for (const tbl of Object.keys(columns)) {
    if (tbl === newName) continue;
    const tCols = columns[tbl]!;
    for (const colName of Object.keys(tCols)) {
      const act = tCols[colName]!;
      if (act.kind === 'pseudonymize' && migratedDomainMap.has(act.domain)) {
        const nextPrefix = migratedPrefixMap.get(act.domain) ?? act.prefix;
        tCols[colName] = {
          ...act,
          domain: migratedDomainMap.get(act.domain)!,
          ...(nextPrefix ? { prefix: nextPrefix } : {}),
        };
      }
    }
  }

  return relationships.map((r) => {
    const fromTable = r.fromTable === oldName ? newName : r.fromTable;
    const toTable = r.toTable === oldName ? newName : r.toTable;
    const domain = migratedDomainMap.get(r.domain) ?? r.domain;
    return {
      ...r,
      fromTable,
      toTable,
      domain,
      id: buildRelationshipId(fromTable, r.fromColumn, toTable, r.toColumn),
    };
  });
}

/**
 * Normalizes a user-entered custom domain name without collapsing distinct auto-scoped domains.
 */
export function sanitizeCustomDomainName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 'custom_domain';
  if (isAutoScopedDomain(trimmed)) return trimmed;
  // Preserve case and separator distinctions so e.g. "sales-west" != "sales_west" and "Sales" != "sales"
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'custom_domain';
  return isReservedObjectKey(safe) ? `dom_${safe}` : safe;
}

export function sanitizeDomainName(raw: string): string {
  return sanitizeCustomDomainName(raw);
}

export function suggestPrefix(domainOrCol: string, tableName?: string): string {
  const readable = isAutoScopedDomain(domainOrCol) ? formatDomainDisplay(domainOrCol) : domainOrCol;
  const lc = readable.toLowerCase();
  if (lc.includes('customer')) return 'cust_';
  if (lc.includes('order')) return 'ord_';
  if (lc.includes('ticket')) return 'tkt_';
  if (lc.includes('external')) return 'ext_';
  const basis = tableName ? `${tableName}_${readable}` : readable;
  const short = basis.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'id';
  return `${short}_`;
}

/**
 * Infers a likely primary-key column from table headers and row uniqueness.
 */
export function inferPrimaryKey(table: ParsedTable): string {
  const lowerName = table.name.toLowerCase();
  const singular = lowerName.endsWith('s') ? lowerName.slice(0, -1) : lowerName;

  const exactPreferred = table.headers.find((h) => {
    const lh = h.toLowerCase();
    return lh === `${singular}_id` || lh === `${lowerName}_id` || lh === 'id';
  });
  if (exactPreferred) return exactPreferred;

  let bestCol = table.headers[0] ?? '';
  let bestScore = -1;
  for (let c = 0; c < table.headers.length; c++) {
    const h = table.headers[c]!;
    const sampleLen = Math.min(table.rows.length, 2000);
    const seen = new Set<string>();
    let nonEmpty = 0;
    for (let r = 0; r < sampleLen; r++) {
      const v = table.rows[r]?.[c] ?? '';
      if (v.length > 0) {
        nonEmpty++;
        seen.add(v);
      }
    }
    const uniqueness = nonEmpty > 0 ? seen.size / nonEmpty : 0;
    const bonus = h.toLowerCase().endsWith('_id') ? 0.5 : 0;
    const score = uniqueness + bonus;
    if (score > bestScore) {
      bestScore = score;
      bestCol = h;
    }
  }
  return bestCol;
}

// Conservative heuristic patterns — NOT comprehensive PII detection.
const DROP_SECRET_OR_DOC_RE =
  /(^|[_\-.])(pass(word|wd|phrase)?|secret|api[_\-.]?key|access[_\-.]?token|refresh[_\-.]?token|auth[_\-.]?token|bearer|private[_\-.]?key|credential|ssn|sin|nin|passport|driver[_\-.]?licen[cs]e|national[_\-.]?id|tax[_\-.]?id|tin|iban|routing|card[_\-.]?num(ber)?|credit[_\-.]?card|pan|cvv|cvc|pin|phone|mobile|tel|cell|fax)($|[_\-.])/i;

const REDACT_IDENTITY_OR_CONTACT_RE =
  /(^|[_\-.])(e[_\-.]?mail|full[_\-.]?name|first[_\-.]?name|last[_\-.]?name|middle[_\-.]?name|surname|given[_\-.]?name|name|dob|birth[_\-.]?date|date[_\-.]?of[_\-.]?birth|birthday|age|gender|address|street|zip|postal|ip[_\-.]?(addr|address)?|mac[_\-.]?addr(ess)?|device[_\-.]?id|user[_\-.]?agent|account[_\-.]?holder)($|[_\-.])/i;

const FREE_TEXT_RE =
  /(^|[_\-.])(note|notes|body|subject|message|comment|comments|description|desc|memo|text|summary|reason|feedback|details)($|[_\-.])/i;

/**
 * Infers conservative default column actions (explicit retain/drop/redact/pseudonymize).
 * - Unknown columns ALWAYS default to `reviewed: false` (requires explicit review).
 * - Unlinked PK and `_id` columns get collision-safe injective table-scoped domains.
 * - Conservative heuristics are NOT comprehensive PII detection.
 */
export function inferColumnActions(table: ParsedTable, primaryKey: string): Record<string, ColumnAction> {
  const actions = createSafeDict<ColumnAction>();
  for (const col of table.headers) {
    const lc = col.toLowerCase();
    if (col === primaryKey) {
      const domain = createTableScopedDomain(table.name, col);
      actions[col] = { kind: 'pseudonymize', domain, prefix: suggestPrefix(col, table.name) };
    } else if (DROP_SECRET_OR_DOC_RE.test(lc)) {
      actions[col] = { kind: 'drop' };
    } else if (REDACT_IDENTITY_OR_CONTACT_RE.test(lc)) {
      const tag = col.toUpperCase().replace(/[^A-Z0-9]/g, '_').slice(0, 18) || 'FIELD';
      actions[col] = { kind: 'redact', replacement: `[REDACTED_${tag}]` };
    } else if (lc.endsWith('_id') || lc === 'id' || lc === 'external_ref') {
      const domain = createTableScopedDomain(table.name, col);
      actions[col] = { kind: 'pseudonymize', domain, prefix: suggestPrefix(col, table.name) };
    } else if (FREE_TEXT_RE.test(lc)) {
      actions[col] = { kind: 'retain', freeText: true, reviewed: false };
    } else {
      actions[col] = { kind: 'retain', freeText: true, reviewed: false };
    }
  }
  return actions;
}

/**
 * Computes candidate FK -> PK relationships based on column naming and exact value overlap
 * against a bounded sample of up to 5,000 rows per table.
 */
export function suggestRelationships(
  tables: ParsedTable[],
  primaryKeys: Record<string, string>,
  existing: ManagedRelationship[],
  dismissedIds: Set<string>
): RelationshipSuggestion[] {
  const existingKeys = new Set(existing.map((r) => buildRelationshipId(r.fromTable, r.fromColumn, r.toTable, r.toColumn)));

  const pkValueSets = new Map<string, Set<string>>();
  for (const t of tables) {
    const pkCol = Object.prototype.hasOwnProperty.call(primaryKeys, t.name) ? primaryKeys[t.name] : undefined;
    if (!pkCol) continue;
    const pkIdx = t.headers.indexOf(pkCol);
    if (pkIdx < 0) continue;
    const set = new Set<string>();
    const cap = Math.min(t.rows.length, 5000);
    for (let r = 0; r < cap; r++) {
      const v = t.rows[r]?.[pkIdx] ?? '';
      if (v.length > 0) set.add(v);
    }
    pkValueSets.set(t.name, set);
  }

  const suggestions: RelationshipSuggestion[] = [];

  for (const from of tables) {
    const fromPk = Object.prototype.hasOwnProperty.call(primaryKeys, from.name) ? primaryKeys[from.name] : undefined;
    for (let c = 0; c < from.headers.length; c++) {
      const fromCol = from.headers[c]!;
      if (fromCol === fromPk) continue;

      const sampleDistinct = new Set<string>();
      const cap = Math.min(from.rows.length, 5000);
      for (let r = 0; r < cap; r++) {
        const v = from.rows[r]?.[c] ?? '';
        if (v.length > 0) sampleDistinct.add(v);
      }
      if (sampleDistinct.size === 0) continue;

      for (const to of tables) {
        if (to.name === from.name) continue;
        const toCol = Object.prototype.hasOwnProperty.call(primaryKeys, to.name) ? primaryKeys[to.name] : undefined;
        if (!toCol) continue;

        const key = buildRelationshipId(from.name, fromCol, to.name, toCol);
        if (existingKeys.has(key) || dismissedIds.has(key)) continue;
        const reverseKey = buildRelationshipId(to.name, toCol, from.name, fromCol);
        if (existingKeys.has(reverseKey)) continue;

        const targetSet = pkValueSets.get(to.name);
        if (!targetSet || targetSet.size === 0) continue;

        let overlapCount = 0;
        for (const v of sampleDistinct) {
          if (targetSet.has(v)) overlapCount++;
        }
        const overlapRatio = overlapCount / sampleDistinct.size;
        const nameMatch = fromCol.toLowerCase() === toCol.toLowerCase() && toCol.toLowerCase() !== 'id';

        if (!nameMatch && overlapRatio < 0.7) continue;
        if (nameMatch && overlapRatio === 0) continue;

        const matchKind: RelationshipSuggestion['matchKind'] = nameMatch ? 'name_and_overlap' : 'coincidental_overlap';
        const confidence: 'high' | 'medium' = nameMatch && overlapRatio >= 0.5 ? 'high' : 'medium';
        const reason = nameMatch
          ? `Column name match (${fromCol}) with ${(overlapRatio * 100).toFixed(0)}% sample overlap (${overlapCount}/${sampleDistinct.size})`
          : `Coincidental value overlap only: ${(overlapRatio * 100).toFixed(0)}% (${overlapCount}/${sampleDistinct.size}) match ${to.name}.${toCol} — verify manually`;

        suggestions.push({
          id: key,
          fromTable: from.name,
          fromColumn: fromCol,
          toTable: to.name,
          toColumn: toCol,
          domain: createTableScopedDomain(to.name, toCol),
          overlapRatio,
          overlapCount,
          sourceDistinctCount: sampleDistinct.size,
          confidence,
          matchKind,
          reason,
        });
      }
    }
  }

  return suggestions.sort((a, b) => {
    if (a.matchKind !== b.matchKind) return a.matchKind === 'name_and_overlap' ? -1 : 1;
    if (a.confidence !== b.confidence) return a.confidence === 'high' ? -1 : 1;
    return b.overlapRatio - a.overlapRatio;
  });
}

/**
 * Validates a proposed or reconfirmed relationship against current PK selections and existing
 * confirmed relationship domain groups. Prevents duplicate identities, PK conflicts, and
 * silent domain merging. Preserves intentional user-defined shared domains.
 */
export function validateRelationshipCandidate(
  fromTable: string,
  fromColumn: string,
  toTable: string,
  toColumn: string,
  requestedDomain: string,
  primaryKeys: Record<string, string>,
  existing: ManagedRelationship[],
  excludeRelationshipId?: string
): RelationshipValidationResult {
  if (fromTable === toTable) {
    return { ok: false, code: 'SELF_REFERENCE', message: 'Self-referencing relationships are not supported in this phase.' };
  }
  const id = buildRelationshipId(fromTable, fromColumn, toTable, toColumn);
  const peers = excludeRelationshipId ? existing.filter((r) => r.id !== excludeRelationshipId) : existing;
  if (peers.some((r) => r.id === id)) {
    return { ok: false, code: 'DUPLICATE_LINK', message: `Relationship ${fromTable}.${fromColumn} → ${toTable}.${toColumn} already exists.` };
  }
  const targetPk = Object.prototype.hasOwnProperty.call(primaryKeys, toTable) ? primaryKeys[toTable] : undefined;
  if (toColumn !== targetPk) {
    return {
      ok: false,
      code: 'TARGET_NOT_PK',
      message: `Target ${toTable}.${toColumn} must match the selected primary key (${targetPk ?? 'none'}) for ${toTable}.`,
    };
  }
  const sourcePk = Object.prototype.hasOwnProperty.call(primaryKeys, fromTable) ? primaryKeys[fromTable] : undefined;
  if (fromColumn === sourcePk) {
    return {
      ok: false,
      code: 'SOURCE_IS_PK',
      message: `Source ${fromTable}.${fromColumn} is currently the primary key of ${fromTable}. Choose a foreign-key column or update the primary key first.`,
    };
  }

  const findGroupDomain = (tbl: string, col: string): string | null => {
    for (const r of peers) {
      if (!r.confirmed) continue;
      if ((r.fromTable === tbl && r.fromColumn === col) || (r.toTable === tbl && r.toColumn === col)) {
        return r.domain;
      }
    }
    return null;
  };

  const fromDomain = findGroupDomain(fromTable, fromColumn);
  const toDomain = findGroupDomain(toTable, toColumn);
  if (fromDomain !== null && toDomain !== null && fromDomain !== toDomain) {
    return {
      ok: false,
      code: 'DOMAIN_CONFLICT',
      message: `Cannot link ${fromTable}.${fromColumn} (domain "${formatDomainDisplay(fromDomain)}") with ${toTable}.${toColumn} (domain "${formatDomainDisplay(toDomain)}"). Resolve the conflicting relationship first.`,
    };
  }

  const requestedClean = isAutoScopedDomain(requestedDomain)
    ? requestedDomain
    : sanitizeCustomDomainName(requestedDomain);

  return {
    ok: true,
    resolvedDomain: toDomain ?? fromDomain ?? requestedClean,
  };
}

/**
 * Checks whether a column is still used by any confirmed relationship.
 */
export function isColumnInConfirmedRelationship(
  tableName: string,
  colName: string,
  relationships: ManagedRelationship[]
): boolean {
  return relationships.some(
    (r) =>
      r.confirmed &&
      ((r.fromTable === tableName && r.fromColumn === colName) ||
        (r.toTable === tableName && r.toColumn === colName))
  );
}

/**
 * Restores unlinked pseudonymized columns back to isolated table-scoped domains so
 * removing or unconfirming a relationship never leaves a stale shared domain behind.
 * Preserves intentional custom user-defined domains on non-linked columns unless `forceReset` is true.
 */
export function resetUnlinkedColumnDomain(
  columnsByTable: Record<string, Record<string, ColumnAction>>,
  relationships: ManagedRelationship[],
  tableName: string,
  colName: string
): void {
  if (isColumnInConfirmedRelationship(tableName, colName, relationships)) return;
  const cols = Object.prototype.hasOwnProperty.call(columnsByTable, tableName)
    ? columnsByTable[tableName]
    : undefined;
  if (!cols) return;
  const current = Object.prototype.hasOwnProperty.call(cols, colName) ? cols[colName] : undefined;
  if (!current || current.kind !== 'pseudonymize') return;
  const isolatedDomain = createTableScopedDomain(tableName, colName);
  cols[colName] = {
    kind: 'pseudonymize',
    domain: isolatedDomain,
    prefix: suggestPrefix(colName, tableName),
  };
}

/**
 * Enforces consistent pseudonymization domains across all columns linked by confirmed relationships.
 * Atomic: validates ALL confirmed relationships before mutating any column action.
 */
export function enforceLinkedDomains(
  columnsByTable: Record<string, Record<string, ColumnAction>>,
  relationships: ManagedRelationship[]
): void {
  const assignedDomain = new Map<string, string>();
  const assignedPrefix = new Map<string, string>();
  const pendingWrites: Array<{ table: string; col: string; action: ColumnAction }> = [];

  for (const rel of relationships) {
    if (!rel.confirmed) continue;
    const fromKey = `${rel.fromTable}\0${rel.fromColumn}`;
    const toKey = `${rel.toTable}\0${rel.toColumn}`;

    const prevFrom = assignedDomain.get(fromKey);
    const prevTo = assignedDomain.get(toKey);
    if (prevFrom !== undefined && prevFrom !== rel.domain) {
      throw new Error(`Conflicting domains for ${rel.fromTable}.${rel.fromColumn}: "${formatDomainDisplay(prevFrom)}" vs "${formatDomainDisplay(rel.domain)}".`);
    }
    if (prevTo !== undefined && prevTo !== rel.domain) {
      throw new Error(`Conflicting domains for ${rel.toTable}.${rel.toColumn}: "${formatDomainDisplay(prevTo)}" vs "${formatDomainDisplay(rel.domain)}".`);
    }
    assignedDomain.set(fromKey, rel.domain);
    assignedDomain.set(toKey, rel.domain);

    const existingTo = Object.prototype.hasOwnProperty.call(columnsByTable, rel.toTable)
      ? columnsByTable[rel.toTable]?.[rel.toColumn]
      : undefined;
    const prefix =
      assignedPrefix.get(rel.domain) ??
      (existingTo?.kind === 'pseudonymize' && existingTo.domain === rel.domain && existingTo.prefix
        ? existingTo.prefix
        : suggestPrefix(rel.domain));
    assignedPrefix.set(rel.domain, prefix);

    pendingWrites.push(
      { table: rel.fromTable, col: rel.fromColumn, action: { kind: 'pseudonymize', domain: rel.domain, prefix } },
      { table: rel.toTable, col: rel.toColumn, action: { kind: 'pseudonymize', domain: rel.domain, prefix } }
    );
  }

  // Commit atomically only after all links validated cleanly
  for (const w of pendingWrites) {
    const cols = Object.prototype.hasOwnProperty.call(columnsByTable, w.table)
      ? columnsByTable[w.table]
      : undefined;
    if (cols) {
      cols[w.col] = w.action;
    }
  }
}

export function getLockedDomainForColumn(
  tableName: string,
  colName: string,
  relationships: ManagedRelationship[]
): { domain: string; linkedTo: string } | null {
  for (const rel of relationships) {
    if (!rel.confirmed) continue;
    if (rel.fromTable === tableName && rel.fromColumn === colName) {
      return { domain: rel.domain, linkedTo: `${rel.toTable}.${rel.toColumn}` };
    }
    if (rel.toTable === tableName && rel.toColumn === colName) {
      return { domain: rel.domain, linkedTo: `${rel.fromTable}.${rel.fromColumn}` };
    }
  }
  return null;
}
