# Contributing to JoinMask

Thank you for helping improve JoinMask. JoinMask is a zero-upload, browser-based relational CSV masking studio.

## Core Principles

1. **Zero runtime third-party dependencies.** Keep browser code built on standard Web APIs (TypeScript, Web Workers, Web Crypto, DOM, SVG).
2. **Offline and zero-upload by default.** Never add external CDNs, analytics, telemetry, fonts, or API calls. Preserve `connect-src 'none'` in CSP and `public/_headers`.
3. **Fail closed.** Parse errors, schema mismatches, formula-injection headers/keys, confirmed residual identifiers, and unacknowledged review items must block export.
4. **Synthetic data only.** Never commit real customer, employee, or production CSVs, keys, or personal paths in fixtures, tests, issues, or PRs.

## Local Setup

```bash
npm ci
npm run generate:fixtures   # Optional: creates 50,000-row synthetic fixture
npm run typecheck
npm test
npm run build
npm run verify:dist         # Confirms dist/_headers and dist/index.html exist
```

## Pull Request Workflow

1. Create a focused branch from `main`.
2. Add or update targeted Vitest regression tests for behavior changes.
3. Run `npm run typecheck && npm test && npm run build && npm run verify:dist`.
4. Avoid claiming guaranteed anonymity, comprehensive PII detection, or untested browser support in code or docs.
5. Complete the pull request template checklist.

## Security Issues

Please do **not** open public issues for security vulnerabilities. Follow [SECURITY.md](./SECURITY.md).
