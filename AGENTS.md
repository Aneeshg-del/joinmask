# AGENTS.md — Repository Engineering Guidelines

JoinMask is a zero-upload, browser-based relational CSV masking studio.

## Hard Constraints

- **Zero runtime dependencies.** Use standard TypeScript, DOM, SVG, Web Workers, and Web Crypto only.
- **Zero outbound network calls.** Preserve `connect-src 'none'` in `index.html`, `public/_headers`, and `hosting/nginx-headers.conf`. Keep the worker inlined (`?worker&inline`).
- **Fail-closed security model.** Never bypass export gates (`integrity.status === 'PASS'`, `confirmed.total === 0`, `pendingAcknowledgments.length === 0`, `!staleAcknowledgmentRejected`).
- **Privacy hygiene.** Never expose `runFingerprint`, user table/column/domain names, null marker strings, file paths, or raw source values inside shareable `generic_labels_v1` reports.
- **Conservative defaults.** Unknown columns default to `reviewed: false`. All unreviewed retained columns are gated independently of `freeText`. Default domain IDs use injective `d_<len>_<hex>_<len>_<hex>` encoding and migrate on table rename.
- **Honest claims only.** Never claim guaranteed anonymization, comprehensive PII detection, unconditional safe disclosure, or untested browser compatibility.
- **Synthetic fixtures only.** Never commit real data or personal paths.

## Standard Commands

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run verify:dist
```

## Key Architecture Map

- `src/csv/` — bounded RFC 4180 parser (`parser.ts`), serializer + formula guard (`serializer.ts`), independent re-parser (`verify-parser.ts`), iterative Aho-Corasick matcher (`aho-corasick.ts`).
- `src/crypto/pseudonymizer.ts` — ephemeral Web Crypto `HMAC-SHA256`, length-prefixed UTF-8 framing, explicit bidirectional collision handling.
- `src/engine/` — schema validation (`schema.ts`), relationships & injective domains (`relationships.ts`), pipeline (`pipeline.ts`), verifier & fingerprint binding (`verifier.ts`), synthetic sample (`sample-data.ts`).
- `src/worker/mask.worker.ts` — inline Web Worker echoing monotonic `runId` and withholding buffers when disallowed.
- `src/ui/` — centralized state (`state.ts`), shell & async guards (`app.ts`), ER diagram (`relationship-map.ts`), and 5 workspace views (`views/*.ts`).
