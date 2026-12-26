# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` (release candidate) | Yes |

## Reporting a Vulnerability

Please report suspected security or privacy vulnerabilities **privately** rather than opening a public GitHub issue:

1. Use **GitHub Security Advisories** ("Report a vulnerability" on the repository Security tab once published), **or**
2. Contact the maintainer privately with:
   - A clear description of the issue and affected file/function
   - Minimal **synthetic** reproduction steps (never send real personal or production data)
   - Expected vs. actual security or privacy behavior

Maintainer target response: initial acknowledgment within 72 hours, triage and remediation plan based on severity.

## Security Architecture & Boundaries

- Processing occurs locally inside a browser Web Worker using ephemeral, non-extractable Web Crypto `HMAC-SHA256` keys (`128-bit` default truncation).
- Outbound network connections are restricted by CSP (`connect-src 'none'`).
- Original data, session keys, and identifier mappings are never persisted.
- Shareable `generic_labels_v1` reports exclude `runFingerprint`, user table/column/domain names, null marker strings, file paths, and raw source values.

## Known Non-Guarantees

- **Pseudonymization is not anonymization.** Quasi-identifiers, numeric amounts, dates, distributions, and retained free text can still enable re-identification.
- **Heuristics are conservative, not exhaustive.** Built-in column classification and residual scanning do not guarantee comprehensive PII detection.
- **Integrity PASS ≠ safe disclosure.** Always inspect Masking Review findings before sharing masked outputs.
