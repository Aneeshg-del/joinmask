import type { FormulaGuardMode } from '../types';

const FORMULA_TRIGGER_CODES = new Set([
  0x3d, // '='
  0x2b, // '+'
  0x2d, // '-'
  0x40, // '@'
  0x09, // '\t'
  0x0d, // '\r'
]);

const NUMERIC_LITERAL_RE = /^-?\d+(\.\d+)?$/;

export function isFormulaLikeValue(value: string, allowSignedNumericLiterals: boolean): boolean {
  if (value.length === 0) return false;

  const first = value.charCodeAt(0);
  if (FORMULA_TRIGGER_CODES.has(first)) {
    if (allowSignedNumericLiterals && (first === 0x2d || first === 0x2b) && NUMERIC_LITERAL_RE.test(value)) {
      return false;
    }
    return true;
  }

  // Also check strings starting with spaces followed by formula triggers (e.g. " =CMD|...")
  if (first === 0x20 || first === 0x0a) {
    let idx = 0;
    while (idx < value.length && (value.charCodeAt(idx) === 0x20 || value.charCodeAt(idx) === 0x0a)) {
      idx++;
    }
    if (idx < value.length && FORMULA_TRIGGER_CODES.has(value.charCodeAt(idx))) {
      return true;
    }
  }

  return false;
}

export interface FormulaSanitizeResult {
  value: string;
  detected: boolean;
  neutralized: boolean;
}

export function applyFormulaGuard(
  value: string,
  mode: FormulaGuardMode,
  allowSignedNumericLiterals: boolean
): FormulaSanitizeResult {
  if (mode === 'off') {
    return { value, detected: false, neutralized: false };
  }
  const detected = isFormulaLikeValue(value, allowSignedNumericLiterals);
  if (!detected) {
    return { value, detected: false, neutralized: false };
  }
  if (mode === 'flag_only') {
    return { value, detected: true, neutralized: false };
  }
  if (mode === 'redact') {
    return { value: '[FORMULA_REDACTED]', detected: true, neutralized: true };
  }
  // prefix_apostrophe: neutralizes execution in Excel/Sheets/Calc while preserving readable text
  return { value: `'${value}`, detected: true, neutralized: true };
}

/**
 * RFC 4180 CSV cell escaping. Quotes any field containing comma, quote, CR, or LF.
 */
export function escapeCsvField(value: string): string {
  let needsQuote = false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 44 /* , */ || c === 34 /* " */ || c === 10 /* \n */ || c === 13 /* \r */) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return value;
  return `"${value.replaceAll('"', '""')}"`;
}

export function serializeCsvRow(fields: string[]): string {
  let line = '';
  for (let i = 0; i < fields.length; i++) {
    if (i > 0) line += ',';
    line += escapeCsvField(fields[i] ?? '');
  }
  return line;
}

export function serializeCsv(headers: string[], rows: string[][]): string {
  const parts: string[] = new Array(rows.length + 1);
  parts[0] = serializeCsvRow(headers);
  for (let i = 0; i < rows.length; i++) {
    parts[i + 1] = serializeCsvRow(rows[i] ?? []);
  }
  return parts.join('\n') + '\n';
}
