# JoinMask v0.1.0 Release Candidate — Maintainer Handoff

## Summary

JoinMask v0.1.0 RC completes Phase 0 through Phase 4 hardening with zero runtime third-party dependencies, strict CSP (`connect-src 'none'`), inline Web Worker execution, and full separation between **Integrity Status** and **Masking Review Status**.

## Verification Matrix (Last Run)

- **TypeScript (`tsc --noEmit`)**: Verified in Phase 4 final run.
- **Vitest (`npm test`)**: Full suite including Phase 4 formula-header and table-rename/reimport regressions.
- **Production build (`npm run build && npm run verify:dist`)**: Produces `dist/index.html`, CSS, single JS bundle (with inline worker), and `dist/_headers`.
- **Browser compatibility**:
  - **Verified offline:** Google Chrome / Chromium (`159.0.8154.113`, macOS `arm64`, 8 GB RAM).
  - **Pending manual check:** Safari `27.3` (`safaridriver` requires enabling Developer → Allow remote automation).
  - **Unavailable in dev environment:** Firefox.

## Key Security Properties to Preserve

1. `dist/_headers` must be present and served unchanged by Cloudflare Pages (enforces `connect-src 'none'`, `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, `no-referrer`, `COOP`/`COEP`/`CORP`, `no-store`).
2. `runFingerprint` lives exclusively in local `approvalBinding` — never inside shareable `VerificationReport`.
3. `renameTableInSchemaState()` migrates auto-scoped domains owned by the renamed table while preserving custom domains and confirmed links.
4. Formula-like CSV headers fail closed (`UNSAFE_CSV_HEADER`) under protective formula modes (`prefix_apostrophe`, `redact`).

## Deferred Roadmap (Post v0.1.0)

- Streaming/low-memory verification for >100k–250k rows on 8 GB devices.
- Optional case-insensitive / normalized residual identifier matching.
- Manual Safari and Firefox cross-browser verification suite.
- Versioned Service Worker / signed desktop packaging for permanent offline installability.
- Composite primary keys, alternate CSV delimiters (TSV/semicolon), and non-UTF-8 encoding support.
