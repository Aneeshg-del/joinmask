import type { ParsedTable, ParserLimits } from '../types';

export const DEFAULT_PARSER_LIMITS: ParserLimits = {
  // Conservative defaults tuned to stay comfortably within the 50k benchmark (< 500 MB RSS delta)
  // on 8 GB devices; 150k rows crossed +545 MiB RSS delta and requires future streaming verification.
  maxFileSizeBytes: 10 * 1024 * 1024, // 10 MB
  maxTotalBytes: 20 * 1024 * 1024, // 20 MB
  maxRowsPerTable: 50_000,
  maxTotalRows: 75_000,
  maxColumns: 64,
  maxFieldLength: 32 * 1024, // 32 KiB
  maxLineNumberReport: 100,
};

export class CsvParseError extends Error {
  public readonly code: string;
  public readonly line: number;
  public readonly column: number;
  public readonly tableName: string;

  constructor(code: string, message: string, tableName: string, line = 0, column = 0) {
    super(`[${tableName}] ${message}${line > 0 ? ` (line ${line}, col ${column})` : ''}`);
    this.name = 'CsvParseError';
    this.code = code;
    this.tableName = tableName;
    this.line = line;
    this.column = column;
  }
}

export interface ParseOptions {
  tableName: string;
  fileName?: string;
  mimeType?: string;
  limits: ParserLimits;
  strict: boolean;
  /** Chunk size for bounded decoding when input is Uint8Array. Default 64 KiB. */
  chunkSizeBytes?: number;
}

const ALLOWED_EXTENSIONS = new Set(['.csv']);
const DISALLOWED_MIME_PREFIXES = ['application/vnd.', 'application/pdf', 'image/', 'audio/', 'video/', 'application/zip'];

export function validateInputFileMetadata(
  tableName: string,
  fileName: string,
  mimeType: string,
  byteLength: number,
  limits: ParserLimits
): void {
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';

  if (ext !== '' && !ALLOWED_EXTENSIONS.has(ext)) {
    throw new CsvParseError(
      'UNSUPPORTED_FILE_TYPE',
      `Unsupported file extension "${ext}". Only .csv files are accepted.`,
      tableName
    );
  }

  const lowerMime = mimeType.toLowerCase();
  if (lowerMime !== '' && DISALLOWED_MIME_PREFIXES.some((prefix) => lowerMime.startsWith(prefix))) {
    throw new CsvParseError(
      'UNSUPPORTED_MIME_TYPE',
      `Unsupported MIME type "${mimeType}". Only plain-text UTF-8 CSV is accepted.`,
      tableName
    );
  }

  if (byteLength === 0) {
    throw new CsvParseError('EMPTY_FILE', 'File is empty (0 bytes).', tableName);
  }

  if (byteLength > limits.maxFileSizeBytes) {
    throw new CsvParseError(
      'FILE_TOO_LARGE',
      `File size (${byteLength} bytes) exceeds limit (${limits.maxFileSizeBytes} bytes).`,
      tableName
    );
  }
}

/**
 * Checks leading magic bytes to reject binary containers disguised as .csv (e.g. XLSX/ZIP, PDF, PNG).
 */
function detectBinarySignature(bytes: Uint8Array, tableName: string): void {
  // ZIP / XLSX / DOCX: PK\x03\x04 or PK\x05\x06
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
    throw new CsvParseError(
      'BINARY_UNSUPPORTED',
      'Detected ZIP/XLSX binary signature; only plain UTF-8 CSV is supported.',
      tableName
    );
  }
  // PDF: %PDF
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    throw new CsvParseError(
      'BINARY_UNSUPPORTED',
      'Detected PDF binary signature; only plain UTF-8 CSV is supported.',
      tableName
    );
  }
  // Reject NUL bytes in first 64 KiB (strong indicator of binary or UTF-16)
  const scanLen = Math.min(bytes.length, 65536);
  for (let i = 0; i < scanLen; i++) {
    if (bytes[i] === 0x00) {
      throw new CsvParseError(
        'BINARY_NULL_BYTE',
        `Detected NUL byte at offset ${i}; file does not appear to be UTF-8 CSV.`,
        tableName
      );
    }
  }
}

/**
 * Bounded, chunked RFC 4180 CSV parser.
 * Never coerces values to numbers or booleans; preserves leading zeroes and Unicode verbatim.
 */
export function parseCsvBytes(bytes: Uint8Array, options: ParseOptions): ParsedTable {
  const { tableName, limits, strict } = options;
  const chunkSize = options.chunkSizeBytes ?? 64 * 1024;

  validateInputFileMetadata(
    tableName,
    options.fileName ?? `${tableName}.csv`,
    options.mimeType ?? 'text/csv',
    bytes.byteLength,
    limits
  );
  detectBinarySignature(bytes, tableName);

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  let headers: string[] | null = null;
  const rows: string[][] = [];

  let hadBom = false;
  let sawFirstChar = false;
  let sawCrLf = false;
  let sawLf = false;
  let sawCr = false;

  let line = 1;
  let col = 1;

  // Parser state machine
  // 0 = fieldStart, 1 = inUnquotedField, 2 = inQuotedField, 3 = afterClosingQuote
  let state: 0 | 1 | 2 | 3 = 0;
  let pendingCr = false;
  let field = '';
  let fieldLen = 0;
  let fieldStartLine = 1;
  let fieldStartCol = 1;
  let fieldHadNewline = false;
  let currentRow: string[] = [];
  let quotedFieldsCount = 0;
  let multilineFieldsCount = 0;
  let maxFieldLengthSeen = 0;

  const pushField = (): void => {
    if (fieldLen > maxFieldLengthSeen) {
      maxFieldLengthSeen = fieldLen;
    }
    if (fieldHadNewline) {
      multilineFieldsCount++;
    }
    currentRow.push(field);
    if (currentRow.length > limits.maxColumns) {
      throw new CsvParseError(
        'TOO_MANY_COLUMNS',
        `Row exceeds maximum column count (${limits.maxColumns}).`,
        tableName,
        line,
        col
      );
    }
    field = '';
    fieldLen = 0;
    fieldHadNewline = false;
  };

  const finalizeRow = (): void => {
    // Ignore completely empty trailing line after final newline
    if (currentRow.length === 1 && currentRow[0] === '' && headers !== null && headers.length > 1) {
      currentRow = [];
      return;
    }
    if (headers === null) {
      if (currentRow.length === 0 || (currentRow.length === 1 && currentRow[0] === '')) {
        throw new CsvParseError('EMPTY_HEADER', 'CSV header row is empty.', tableName, 1, 1);
      }
      const seen = new Set<string>();
      for (let i = 0; i < currentRow.length; i++) {
        const h = currentRow[i] ?? '';
        if (strict && h.trim() === '') {
          throw new CsvParseError(
            'EMPTY_HEADER_NAME',
            `Header column at index ${i} is empty.`,
            tableName,
            1,
            i + 1
          );
        }
        if (strict && seen.has(h)) {
          throw new CsvParseError(
            'DUPLICATE_HEADER',
            `Duplicate header column name "${h}".`,
            tableName,
            1,
            i + 1
          );
        }
        seen.add(h);
      }
      headers = currentRow;
      currentRow = [];
      return;
    }

    if (currentRow.length !== headers.length) {
      if (strict) {
        throw new CsvParseError(
          'COLUMN_COUNT_MISMATCH',
          `Expected ${headers.length} columns on data row ${rows.length + 1}, got ${currentRow.length}.`,
          tableName,
          line,
          col
        );
      }
      while (currentRow.length < headers.length) {
        currentRow.push('');
      }
      if (currentRow.length > headers.length) {
        currentRow.length = headers.length;
      }
    }

    if (rows.length >= limits.maxRowsPerTable) {
      throw new CsvParseError(
        'TOO_MANY_ROWS',
        `Row count exceeds maximum allowed (${limits.maxRowsPerTable}).`,
        tableName,
        line,
        col
      );
    }

    rows.push(currentRow);
    currentRow = [];
  };

  const appendChar = (ch: string): void => {
    fieldLen++;
    if (fieldLen > limits.maxFieldLength) {
      throw new CsvParseError(
        'FIELD_TOO_LARGE',
        `Field exceeds maximum length (${limits.maxFieldLength} chars).`,
        tableName,
        fieldStartLine,
        fieldStartCol
      );
    }
    field += ch;
  };

  const appendSlice = (chunk: string, start: number, end: number): void => {
    const len = end - start;
    if (len <= 0) return;
    fieldLen += len;
    if (fieldLen > limits.maxFieldLength) {
      throw new CsvParseError(
        'FIELD_TOO_LARGE',
        `Field exceeds maximum length (${limits.maxFieldLength} chars).`,
        tableName,
        fieldStartLine,
        fieldStartCol
      );
    }
    field += chunk.slice(start, end);
  };

  const processChunk = (text: string): void => {
    let i = 0;
    const len = text.length;

    while (i < len) {
      const ch = text.charAt(i);

      if (!sawFirstChar) {
        sawFirstChar = true;
        if (ch === '\uFEFF') {
          hadBom = true;
          i++;
          continue;
        }
      }

      if (pendingCr) {
        pendingCr = false;
        if (ch === '\n') {
          sawCrLf = true;
          i++;
          if (state === 2) {
            appendChar('\n');
            fieldHadNewline = true;
            line++;
            col = 1;
            continue;
          }
          // Already finalized line on \r; skip paired \n
          continue;
        } else {
          sawCr = true;
          // Fall through and process current char normally
        }
      }

      if (state === 0) {
        // fieldStart
        fieldStartLine = line;
        fieldStartCol = col;
        if (ch === '"') {
          state = 2;
          quotedFieldsCount++;
          col++;
          i++;
        } else if (ch === ',') {
          pushField();
          col++;
          i++;
        } else if (ch === '\r') {
          pendingCr = true;
          pushField();
          finalizeRow();
          line++;
          col = 1;
          i++;
        } else if (ch === '\n') {
          sawLf = true;
          pushField();
          finalizeRow();
          line++;
          col = 1;
          i++;
        } else {
          state = 1;
          appendChar(ch);
          col++;
          i++;
        }
      } else if (state === 1) {
        // Fast scan for delimiter/quote/newline in unquoted field
        const sliceStart = i;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 44 /* , */ || c === 10 /* \n */ || c === 13 /* \r */ || c === 34 /* " */) {
            break;
          }
          i++;
          col++;
        }
        appendSlice(text, sliceStart, i);
        if (i >= len) break;

        const stop = text.charAt(i);
        if (stop === ',') {
          pushField();
          state = 0;
          col++;
          i++;
        } else if (stop === '\r') {
          pendingCr = true;
          pushField();
          finalizeRow();
          state = 0;
          line++;
          col = 1;
          i++;
        } else if (stop === '\n') {
          sawLf = true;
          pushField();
          finalizeRow();
          state = 0;
          line++;
          col = 1;
          i++;
        } else if (stop === '"') {
          if (strict) {
            throw new CsvParseError(
              'UNESCAPED_QUOTE',
              'Unexpected quote character inside an unquoted field.',
              tableName,
              line,
              col
            );
          }
          appendChar('"');
          col++;
          i++;
        }
      } else if (state === 2) {
        // Fast scan inside quoted field until next quote or newline
        const sliceStart = i;
        while (i < len) {
          const c = text.charCodeAt(i);
          if (c === 34 /* " */ || c === 10 /* \n */ || c === 13 /* \r */) {
            break;
          }
          i++;
          col++;
        }
        appendSlice(text, sliceStart, i);
        if (i >= len) break;

        const stop = text.charAt(i);
        if (stop === '"') {
          state = 3;
          col++;
          i++;
        } else if (stop === '\r') {
          pendingCr = true;
          appendChar('\r');
          fieldHadNewline = true;
          line++;
          col = 1;
          i++;
        } else if (stop === '\n') {
          sawLf = true;
          appendChar('\n');
          fieldHadNewline = true;
          line++;
          col = 1;
          i++;
        }
      } else {
        // state === 3: afterClosingQuote
        if (ch === '"') {
          // Escaped double quote ("")
          appendChar('"');
          state = 2;
          col++;
          i++;
        } else if (ch === ',') {
          pushField();
          state = 0;
          col++;
          i++;
        } else if (ch === '\r') {
          pendingCr = true;
          pushField();
          finalizeRow();
          state = 0;
          line++;
          col = 1;
          i++;
        } else if (ch === '\n') {
          sawLf = true;
          pushField();
          finalizeRow();
          state = 0;
          line++;
          col = 1;
          i++;
        } else {
          throw new CsvParseError(
            'INVALID_AFTER_QUOTE',
            `Unexpected character "${ch}" after closing quote.`,
            tableName,
            line,
            col
          );
        }
      }
    }
  };

  try {
    for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
      const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
      const text = decoder.decode(slice, { stream: true });
      if (text.length > 0) {
        processChunk(text);
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0) {
      processChunk(tail);
    }
  } catch (err) {
    if (err instanceof CsvParseError) throw err;
    if (err instanceof TypeError) {
      throw new CsvParseError(
        'INVALID_UTF8',
        'Invalid UTF-8 byte sequence detected; only UTF-8 CSV files are supported.',
        tableName
      );
    }
    throw err;
  }

  const finalState = state as 0 | 1 | 2 | 3;
  if (finalState === 2) {
    throw new CsvParseError(
      'UNCLOSED_QUOTE',
      'Unterminated quoted field reached end of file.',
      tableName,
      fieldStartLine,
      fieldStartCol
    );
  }

  if (finalState === 1 || finalState === 3 || currentRow.length > 0 || fieldLen > 0) {
    pushField();
    finalizeRow();
  }

  if (headers === null) {
    throw new CsvParseError('EMPTY_HEADER', 'No CSV header row found.', tableName, 1, 1);
  }

  const kinds = (sawCrLf ? 1 : 0) + (sawLf ? 1 : 0) + (sawCr ? 1 : 0);
  const lineEnding: ParsedTable['lineEnding'] =
    kinds === 0 ? 'NONE' : kinds > 1 ? 'MIXED' : sawCrLf ? 'CRLF' : 'LF';

  return {
    name: tableName,
    headers,
    rows,
    byteLength: bytes.byteLength,
    hadBom,
    lineEnding,
    quotedFieldsCount,
    multilineFieldsCount,
    maxFieldLengthSeen,
  };
}

export function parseCsvString(text: string, options: ParseOptions): ParsedTable {
  const bytes = new TextEncoder().encode(text);
  return parseCsvBytes(bytes, options);
}
