/**
 * Independent, minimal RFC 4180 re-parser for post-mask verification.
 * Intentionally shares ZERO code with src/csv/parser.ts so serialization/parsing
 * bugs cannot mask each other.
 */
export interface IndependentlyParsedCsv {
  headers: string[];
  rows: string[][];
}

export function independentReparseCsv(csvText: string, tableName: string): IndependentlyParsedCsv {
  const input = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText;
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < n && input[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"') {
        if (field.length > 0) {
          throw new Error(`[VerifyParser:${tableName}] Unexpected quote inside unquoted field at offset ${i}`);
        }
        inQuotes = true;
        i++;
      } else if (ch === ',') {
        record.push(field);
        field = '';
        i++;
      } else if (ch === '\r') {
        record.push(field);
        field = '';
        records.push(record);
        record = [];
        i += i + 1 < n && input[i + 1] === '\n' ? 2 : 1;
      } else if (ch === '\n') {
        record.push(field);
        field = '';
        records.push(record);
        record = [];
        i++;
      } else {
        field += ch;
        i++;
      }
    }
  }

  if (inQuotes) {
    throw new Error(`[VerifyParser:${tableName}] Unclosed quoted field in generated CSV output`);
  }

  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  if (records.length === 0) {
    throw new Error(`[VerifyParser:${tableName}] Generated CSV output is empty`);
  }

  const headers = records[0]!;
  const rows = records.slice(1);

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    if (row.length !== headers.length) {
      throw new Error(
        `[VerifyParser:${tableName}] Column mismatch on masked row ${r + 1}: expected ${headers.length}, got ${row.length}`
      );
    }
  }

  return { headers, rows };
}
