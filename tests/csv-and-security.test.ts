import { describe, expect, it } from 'vitest';
import { CsvParseError, DEFAULT_PARSER_LIMITS, parseCsvBytes, parseCsvString } from '../src/csv/parser';
import { applyFormulaGuard, escapeCsvField, isFormulaLikeValue, serializeCsv } from '../src/csv/serializer';
import { independentReparseCsv } from '../src/csv/verify-parser';

describe('Bounded CSV parser & serializer', () => {
  it('handles Unicode characters, BOM, quoted commas, escaped quotes, and multiline fields', () => {
    const raw =
      '\uFEFFcustomer_id,name,notes\r\n' +
      '00001,"Müller, Jörg","Line 1, ""quoted""\r\nLine 2: café 日本語 علي 🚀"\r\n' +
      '00002,"O\'Connor, Amélie","Single line"\r\n';

    const parsed = parseCsvString(raw, {
      tableName: 'customers',
      limits: DEFAULT_PARSER_LIMITS,
      strict: true,
    });

    expect(parsed.hadBom).toBe(true);
    expect(parsed.headers).toEqual(['customer_id', 'name', 'notes']);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual([
      '00001',
      'Müller, Jörg',
      'Line 1, "quoted"\r\nLine 2: café 日本語 علي 🚀',
    ]);
    expect(parsed.rows[1]).toEqual(['00002', "O'Connor, Amélie", 'Single line']);
    expect(parsed.multilineFieldsCount).toBe(1);

    // Round-trip through serializer and independent reparser
    const serialized = serializeCsv(parsed.headers, parsed.rows);
    const reparsed = independentReparseCsv(serialized, 'customers');
    expect(reparsed.headers).toEqual(parsed.headers);
    expect(reparsed.rows).toEqual(parsed.rows);
  });

  it('preserves leading zeroes verbatim without numeric coercion', () => {
    const raw = 'id,code\n00001,00123\n00010,00000\n01,0001\n';
    const parsed = parseCsvString(raw, {
      tableName: 'codes',
      limits: DEFAULT_PARSER_LIMITS,
      strict: true,
    });
    expect(parsed.rows).toEqual([
      ['00001', '00123'],
      ['00010', '00000'],
      ['01', '0001'],
    ]);
    expect(escapeCsvField('00123')).toBe('00123');
  });

  it('rejects malformed CSV inputs with explicit error codes', () => {
    const unclosedQuote = 'id,name\n1,"unclosed\n2,ok\n';
    expect(() =>
      parseCsvString(unclosedQuote, { tableName: 't', limits: DEFAULT_PARSER_LIMITS, strict: true })
    ).toThrow(CsvParseError);

    const invalidAfterQuote = 'id,name\n1,"abc"def\n';
    expect(() =>
      parseCsvString(invalidAfterQuote, { tableName: 't', limits: DEFAULT_PARSER_LIMITS, strict: true })
    ).toThrow(/Unexpected character/);

    const unescapedQuote = 'id,name\n1,ab"cd\n';
    expect(() =>
      parseCsvString(unescapedQuote, { tableName: 't', limits: DEFAULT_PARSER_LIMITS, strict: true })
    ).toThrow(/Unexpected quote/);

    const mismatchedCols = 'id,name,email\n1,only_two\n';
    expect(() =>
      parseCsvString(mismatchedCols, { tableName: 't', limits: DEFAULT_PARSER_LIMITS, strict: true })
    ).toThrow(/Expected 3 columns/);

    const duplicateHeaders = 'id,name,id\n1,a,2\n';
    expect(() =>
      parseCsvString(duplicateHeaders, { tableName: 't', limits: DEFAULT_PARSER_LIMITS, strict: true })
    ).toThrow(/Duplicate header/);
  });

  it('rejects oversized and unsupported inputs (extension, MIME, binary XLSX/PDF, invalid UTF-8, limits)', () => {
    // Unsupported extension (.xlsx)
    expect(() =>
      parseCsvBytes(new TextEncoder().encode('a,b\n1,2\n'), {
        tableName: 't',
        fileName: 'data.xlsx',
        mimeType: 'text/csv',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/Unsupported file extension/);

    // Unsupported MIME type
    expect(() =>
      parseCsvBytes(new TextEncoder().encode('a,b\n1,2\n'), {
        tableName: 't',
        fileName: 'data.csv',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/Unsupported MIME type/);

    // ZIP/XLSX magic bytes disguised as .csv
    const fakeXlsx = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    expect(() =>
      parseCsvBytes(fakeXlsx, {
        tableName: 't',
        fileName: 'disguised.csv',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/ZIP\/XLSX binary signature/);

    // PDF magic bytes disguised as .csv
    const fakePdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]);
    expect(() =>
      parseCsvBytes(fakePdf, {
        tableName: 't',
        fileName: 'disguised.csv',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/PDF binary signature/);

    // Binary NUL bytes (e.g. UTF-16 or raw binary)
    const withNull = new Uint8Array([0x61, 0x00, 0x62, 0x00]);
    expect(() =>
      parseCsvBytes(withNull, {
        tableName: 't',
        fileName: 'utf16.csv',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/NUL byte/);

    // Invalid UTF-8 bytes
    const invalidUtf8 = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0xff, 0xfe]);
    expect(() =>
      parseCsvBytes(invalidUtf8, {
        tableName: 't',
        fileName: 'badutf8.csv',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/Invalid UTF-8/);

    // Oversized file byte limit
    expect(() =>
      parseCsvBytes(new TextEncoder().encode('id,name\n1,abcdef\n'), {
        tableName: 't',
        limits: { ...DEFAULT_PARSER_LIMITS, maxFileSizeBytes: 10 },
        strict: true,
      })
    ).toThrow(/exceeds limit/);

    // Oversized row limit
    expect(() =>
      parseCsvString('id\n1\n2\n3\n', {
        tableName: 't',
        limits: { ...DEFAULT_PARSER_LIMITS, maxRowsPerTable: 2 },
        strict: true,
      })
    ).toThrow(/Row count exceeds maximum/);

    // Oversized field length
    expect(() =>
      parseCsvString(`id,note\n1,${'x'.repeat(50)}\n`, {
        tableName: 't',
        limits: { ...DEFAULT_PARSER_LIMITS, maxFieldLength: 20 },
        strict: true,
      })
    ).toThrow(/Field exceeds maximum length/);

    // Empty file
    expect(() =>
      parseCsvBytes(new Uint8Array(0), {
        tableName: 't',
        limits: DEFAULT_PARSER_LIMITS,
        strict: true,
      })
    ).toThrow(/empty/);
  });

  it('detects and neutralizes spreadsheet formula injection payloads while preserving negative numbers', () => {
    const payloads = [
      '=SUM(A1:A2)',
      "+CMD|' /C calc'!A0",
      '@HYPERLINK("http://example.invalid","x")',
      '-1+1',
      '\t=1+1',
      '\r=1+1',
      ' =1+1',
    ];
    for (const p of payloads) {
      expect(isFormulaLikeValue(p, true)).toBe(true);
      const prefixed = applyFormulaGuard(p, 'prefix_apostrophe', true);
      expect(prefixed.detected).toBe(true);
      expect(prefixed.neutralized).toBe(true);
      expect(prefixed.value).toBe(`'${p}`);
      expect(isFormulaLikeValue(prefixed.value, true)).toBe(false);

      const redacted = applyFormulaGuard(p, 'redact', true);
      expect(redacted.value).toBe('[FORMULA_REDACTED]');
    }

    // Valid negative numeric literal is preserved when allowSignedNumericLiterals=true
    expect(isFormulaLikeValue('-42.50', true)).toBe(false);
    expect(applyFormulaGuard('-42.50', 'prefix_apostrophe', true).value).toBe('-42.50');
  });
});
