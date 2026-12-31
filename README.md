# JoinMask

**Mask your data. Keep your joins.**

Teams constantly need to share related CSV exports—customers, orders, support tickets—for debugging, analytics, or vendor reviews without exposing raw identifiers and sensitive columns. Naive per-file find-and-replace breaks foreign keys, silently merges collisions, or leaves residual identifiers in free text. **JoinMask** is a zero-upload, browser-based relational CSV masking studio that runs entirely inside a local Web Worker using ephemeral Web Crypto `HMAC-SHA256` keys.

> **Status:** [`v0.1.0` — first public release](https://github.com/Aneeshg-del/joinmask/releases/tag/v0.1.0).
>
> **[Open JoinMask — free, no signup](https://joinmask.pages.dev/)**

![JoinMask 7-second working-app walkthrough using synthetic data](./docs/assets/hero-demo.gif)

[![Featured on ToolVane](https://vane.toolsaid.com/static/badge.svg)](https://vane.toolsaid.com/tool/joinmask/)

## Try it with synthetic data

1. [Open the live demo](https://joinmask.pages.dev/) and choose **Try Synthetic Sample (1-click demo)**.
2. Inspect the customer, order and support-ticket relationships; review masking rules for linked identifiers and sensitive columns.
3. Run verification, review and acknowledge the applicable findings, then export the masked CSVs and generic-label report when the export gates pass.

Your CSVs are processed locally in the browser. Pseudonymization is not guaranteed anonymization: review the results before sharing any data.

![JoinMask architecture summary diagram (vector SVG)](./docs/assets/hero-demo.svg)

## Features

- **Import workspace:** Multi-file UTF-8 CSV drag-and-drop, preflight size/extension/MIME checks before reading bytes, binary container rejection (XLSX/ZIP, PDF, NUL bytes), editable sanitized table names, format summaries, **1-click synthetic sample dataset**, and full session reset.
- **Relationship workspace:** Interactive inline-SVG ER map, primary-key declarations, candidate FK→PK suggestions separating **Name + Overlap** from **Coincidental Overlap**, manual links, collision-safe injective default domain IDs (`sales-west` ≠ `sales_west`, `Sales` ≠ `sales`), table-rename migration, and lifecycle revalidation.
- **Masking workspace:** Explicit per-column actions (`Retain`, `Drop`, `Redact`, `Pseudonymize`), locked consistent domains across confirmed links, configurable HMAC-SHA256 output (`128-bit` default), spreadsheet formula-injection protection (data cells + fail-closed unsafe header check), explicit empty-only null marker default, and a bounded 8-row live preview (raw dropped values and source tooltips hidden by default).
- **Verification workspace:** Independent RFC 4180 re-parser checking row counts, dropped headers, PK uniqueness/nulls, row-by-row FK integrity, cross-domain isolation, and formula safety. Separates **Integrity Status** (`PASS`/`FAIL`) from **Masking Review Status** (`CLEAR`/`REVIEW_REQUIRED`/`BLOCKED`). Includes iterative Aho-Corasick residual scanning (confirmed matches hard-block export; short numeric matches ≤ 7 digits flagged as heuristic/ambiguous) and 3 separate fingerprint-bound acknowledgments.
- **Export workspace:** Fail-closed masked CSV downloads withheld at the worker boundary unless integrity passes, confirmed residuals are `0`, and all required acknowledgments are bound to the exact current run. Exports a `generic_labels_v1` shareable JSON report that excludes `runFingerprint`, original filenames, file paths, table/column/domain names, null marker strings, and raw source values.
- **Themes & accessibility:** Dark (`#101D25` / `#172831` / `#8BE8C1` / `#E6EEF0`) and accessible Light themes (WCAG AA/AAA contrast), keyboard tablist navigation, focus preservation across renders, and `prefers-reduced-motion` support.
- **Zero runtime third-party dependencies.**

## Complete Review Workflow (Synthetic Demo)

1. Click **Try Synthetic Sample (1-click demo)** in **Import** to load 3 related tables (`customers` 40 rows, `orders` 80 rows, `support_tickets` 50 rows).
2. Inspect the ER diagram in **Relationships**: solid mint edges are confirmed PK/FK links; dashed amber edges mark coincidental overlap requiring manual review.
3. Review **Masking** rules: `phone` is dropped (`[DROPPED]` in preview), `full_name`/`email` redacted, linked IDs share consistent pseudonymized domains, and formula payloads (`=SUM(A1:A2)`) are neutralized (`'=SUM(A1:A2)`). Unreviewed retained columns are gated independently of the `freeText` flag.
4. Run **Verification**: observe **Integrity: PASS** separated from **Masking Review: BLOCKED**, pre-existing duplicate PK/orphan counts, and redacted residual metadata.
5. Check the 3 separate acknowledgment scopes and click **Re-verify & Apply** (withdrawing any acknowledgment immediately revokes downloadable URLs and blocks export again).
6. Download the masked CSV files and the `generic_labels_v1` shareable report JSON from **Export**.

## Screenshots

| Dark Mode — Import (1-click demo) | Light Mode — Import |
|---|---|
| ![Import workspace dark](./docs/assets/import-dark.png) | ![Import workspace light](./docs/assets/import-light.png) |

| Dark Mode — Relationships ER Map | Dark Mode — Masking Rules & Locked Domains |
|---|---|
| ![Relationships workspace dark](./docs/assets/relationships-dark.png) | ![Masking workspace dark](./docs/assets/masking-dark.png) |

| Dark Mode — Separate Integrity & Review Panels | Light Mode — Export & Generic-Label Report |
|---|---|
| ![Verify workspace dark](./docs/assets/verify-dark.png) | ![Export workspace light](./docs/assets/export-light.png) |

## Installation & Local Development

Requires Node.js `^22.12.0 || ^24.0.0 || >=26.0.0` (matching Vitest `5.1.2`).

```bash
git clone https://github.com/Aneeshg-del/joinmask.git
cd joinmask
npm ci
npm run generate:fixtures   # Optional: generates 50,000-row synthetic fixture in fixtures/
npm run typecheck           # TypeScript strict check
npm test                    # Complete Vitest regression suite
npm run build               # Production build (copies public/_headers -> dist/_headers)
npm run verify:dist         # Verifies dist/_headers and dist/index.html
npm run preview             # Serves locally at http://127.0.0.1:4189/
```

## Supported Scale Limits (8 GB RAM Target)

Conservative defaults keep browser memory safely within an 8 GB M2 MacBook Air envelope:

| Limit | Default |
|---|---:|
| Max individual file size | `10 MiB` |
| Max combined input size | `20 MiB` |
| Max rows per table | `50,000` |
| Max combined rows | `75,000` |
| Max columns per table | `64` |
| Max field length | `32 KiB` |

A larger `150,000`-row synthetic fixture previously exceeded `+500 MiB` Chrome process-tree RSS delta (`+545.06 MiB`) because source rows, reparsed outputs, and the Aho-Corasick trie reside in RAM concurrently during verification. Default limits intentionally fail closed before that threshold.

## Actual Benchmarks & Measurement Methodology

Measured on **Apple Silicon M2 MacBook Air, 8 GB RAM**, `macOS 27.3`, **Google Chrome `159.0.8154.113`** (headless CDP, offline mode enforced via `Network.emulateNetworkConditions({ offline: true })`, `128-bit` default HMAC-SHA256, `50,000` synthetic rows = `4.12 MB` source / `7.55 MB` masked):

| Metric (3 clean idle runs — Phase 3) | Run 1 | Run 2 | Run 3 | Summary |
|---|---:|---:|---:|---|
| End-to-end wall clock | `922 ms` | `841 ms` | `836 ms` | **Median `841 ms` · Max `922 ms`** |
| Worker pipeline total | `892.14 ms` | `787.34 ms` | `777.51 ms` | **Median `787.34 ms` · Max `892.14 ms`** |
| Parse / Mask / Serialize | `65.9 / 457.9 / 55.8 ms` | `56.3 / 412.1 / 46.2 ms` | `62.7 / 403.2 / 42.2 ms` | — |
| Independent Verify / Residual (AC) | `222.7 / 81.8 ms` | `186.1 / 82.0 ms` | `182.4 / 82.0 ms` | — |
| Chrome process-tree RSS (`ps`) | `1,113.88 MiB` | `1,077.83 MiB` | `1,087.31 MiB` | **Baseline `842.39` → Peak `1,113.88 MiB` (`+271.48 MiB` delta)** |

- **Phase 3 benchmark bundle size (`0` runtime deps):** `136.88 kB` uncompressed / `41.41 kB` gzipped (`dist/index.html` `0.73 kB`, CSS `14.32 kB`, JS incl. inline worker `121.83 kB`).
- **Memory API note:** Chromium does not expose `performance.memory` inside Dedicated Web Workers; RSS delta above measures the entire Chrome multi-process tree (`ps -axo pid,ppid,rss`), not an isolated worker JS heap.
- **Browser verification status:** **Google Chrome / Chromium** is verified offline. **Safari `27.3`** manual smoke test confirmed by the maintainer; hosted offline-after-load workflow also confirmed by the maintainer. **Firefox** has not yet been tested. Automated cross-browser coverage is not yet available.

## Privacy Architecture & Threat Model

- **Zero uploads:** Enforced by CSP (`connect-src 'none'`; worker bundled via Vite `?worker&inline`). `public/_headers` ships automatically to `dist/_headers` for static hosts (Cloudflare Pages / Netlify); see [`docs/DEPLOY_CLOUDFLARE.md`](./docs/DEPLOY_CLOUDFLARE.md) for deployment & header verification checks and [`hosting/nginx-headers.conf`](./hosting/nginx-headers.conf) for Nginx.
- **Cryptographic design:** Fresh non-extractable Web Crypto `HMAC-SHA256` key per run; unambiguous length-prefixed framing `"JOINMASK-V1" || uint32be(domainLen) || domain || uint32be(valueLen) || value || uint32be(counter)`; explicit bidirectional collision detection and rehashing.
- **Ephemeral state:** No `localStorage`, `sessionStorage`, `IndexedDB`, cookies, or persistent mapping vaults. Forward/reverse maps are cleared immediately after verification.
- **Stale & fail-closed guards:** Monotonic `runId`, `sessionId`, import generation, and preview generation prevent stale async tasks from overwriting current state. Preflight file checks reject oversized/unsupported files before calling `arrayBuffer()`.
- **Shareable reports:** `generic_labels_v1` reports replace user table/column/domain/relationship names with generic tokens (`table_1`, `col_1`, `domain_1`, `rel_1`) and omit `runFingerprint`, null marker strings, file paths, and raw source values.

## Limitations (Explicit Non-Guarantees)

- **Not guaranteed anonymity:** Pseudonymization preserves joinability; quasi-identifiers, numeric amounts, dates, distributions, and retained free text can still permit re-identification.
- **Not unconditional safe disclosure:** `Integrity: PASS` proves relational/structural preservation only. Always review masking findings before sharing outputs.
- **Not comprehensive PII detection:** Default heuristics catch common credential/document/contact names conservatively; unknown columns remain unreviewed until checked or acted upon.
- **Offline after load (not yet installable):** Once local assets load, processing works with network disabled. Permanent offline installation across restarts requires a future versioned Service Worker or signed desktop bundle.
- **Format & matching scope:** UTF-8 comma-delimited CSV with single-column PKs only. Aho-Corasick residual matching is case-sensitive exact matching; short numeric IDs (`≤ 7` digits) in free text are classified as `heuristic_ambiguous`.

## Contributing & Security

- Contributions: see [`CONTRIBUTING.md`](./CONTRIBUTING.md) (synthetic data only, zero runtime deps).
- Security reports: please report privately per [`SECURITY.md`](./SECURITY.md).
- License: [MIT](./LICENSE).

## Roadmap (Post v0.1.0)

- Streaming / low-memory verification to support `150k–1M` rows on 8 GB devices.
- Case-folded / normalized residual identifier matching options.
- Cross-browser automated verification on Safari and Firefox.
- Optional versioned Service Worker or signed desktop build for permanent offline installation.
- Composite primary keys, alternate delimiters (TSV/semicolon), and non-UTF-8 encoding support.
