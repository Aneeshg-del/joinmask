## Summary

<!-- Briefly describe the change and why it is needed. -->

## Type of Change

- [ ] Bug fix / security hardening
- [ ] Performance or memory improvement
- [ ] Documentation / assets
- [ ] Focused enhancement

## Checklist

- [ ] Uses **synthetic data only** (no real customer/employee data or personal paths)
- [ ] Zero new runtime third-party dependencies (or explicitly justified)
- [ ] Preserves `connect-src 'none'` CSP and offline processing after load
- [ ] `npm run typecheck` passes
- [ ] `npm test` passes (new/updated regressions included where relevant)
- [ ] `npm run build && npm run verify:dist` passes (`dist/_headers` present)
- [ ] Docs avoid claiming guaranteed anonymity, comprehensive PII detection, or untested browser support
