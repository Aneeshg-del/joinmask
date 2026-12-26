# Changelog

All notable changes to JoinMask are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-27 (Release Candidate)

### Added
- Zero-upload, local-first relational CSV masking studio (Import → Relationships → Masking → Verify → Export).
- Bounded RFC 4180 streaming/chunked CSV parser in an inline Web Worker with strict UTF-8, extension/MIME, binary magic-byte, and resource limits (`10 MiB`/file, `20 MiB` total, `50,000` rows/table, `75,000` total rows).
- Ephemeral, non-extractable Web Crypto `HMAC-SHA256` pseudonymization (`128-bit` default) with length-prefixed UTF-8 domain framing and explicit bidirectional collision resolution.
- Collision-safe injective default domain IDs (`table`/`column` UTF-8 hex encoding) with readable UI labels and table-rename migration.
- Interactive inline-SVG relationship map, candidate FK→PK suggestions distinguishing name+overlap from coincidental overlap, manual PK/FK declarations, domain locking, and lifecycle revalidation.
- Explicit per-column actions (`Retain`, `Drop`, `Redact`, `Pseudonymize`), spreadsheet formula-injection guard (values + fail-closed header check), explicit empty-only null marker default, and bounded 8-row preview (raw dropped values and source tooltips hidden by default).
- Independent RFC 4180 post-mask re-parser and separate **Integrity Status** vs **Masking Review Status** gates.
- Iterative Aho-Corasick residual scanner distinguishing confirmed matches (hard export blocker) from heuristic/ambiguous short-numeric matches.
- Separate, local-only SHA-256 fingerprint-bound acknowledgments (excluded from shareable `generic_labels_v1` reports by default) with immediate revocation on withdrawal or change.
- Monotonic `runId` / `sessionId` / import / preview generation guards preventing stale worker results or cancelled async tasks from publishing obsolete outputs.
- Dark (`#101D25` / `#172831` / `#8BE8C1` / `#E6EEF0`) and accessible Light themes, keyboard navigation, focus preservation, and `prefers-reduced-motion` support.
- One-click synthetic 3-table demo dataset (`customers`, `orders`, `support_tickets`).
- Static-hosting security headers (`public/_headers` copied automatically to `dist/_headers`, plus Nginx reference snippet).
- Zero runtime third-party dependencies.
