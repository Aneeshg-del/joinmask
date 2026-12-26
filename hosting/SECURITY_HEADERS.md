# JoinMask Static-Hosting Privacy & Security Headers

> **Status:** Prepared for future review only. **Nothing has been deployed.**

## Files

- [`_headers`](./_headers) — Cloudflare Pages / Netlify static-header rules.
- [`nginx-headers.conf`](./nginx-headers.conf) — Nginx equivalent snippet.

## Header Rationale

| Header | Value / Purpose |
|---|---|
| `Content-Security-Policy` | Restricts scripts/styles/fonts/images to `'self'`, allows only `'self' blob:` for the inline Web Worker, blocks all outbound network APIs (`connect-src 'none'`), blocks framing (`frame-ancestors 'none'`), form submits (`form-action 'none'`), plugins (`object-src 'none'`), and `<base>` injection (`base-uri 'self'`). |
| `X-Frame-Options: DENY` | Legacy clickjacking protection alongside `frame-ancestors 'none'`. |
| `X-Content-Type-Options: nosniff` | Prevents MIME-type sniffing of CSV/JS/JSON assets. |
| `Referrer-Policy: no-referrer` | Prevents URL/origin referrer leakage on any navigation. |
| `Permissions-Policy` | Explicitly disables camera, microphone, geolocation, payment, USB, and cohort tracking APIs. |
| `COOP / COEP / CORP` | `same-origin` / `require-corp` / `same-origin` isolates the browsing context against cross-origin side channels. |
| `Strict-Transport-Security` | Forces HTTPS when hosted on a TLS origin (omit on plain localhost). |
| `Cache-Control: no-store` | Avoids disk caching of hosted responses where strict ephemerality is preferred; note trade-off below. |

## Note on Offline Processing vs. Permanently Installable Offline App

- **Current state (offline processing after assets load):** Once `index.html`, the CSS bundle, and the single JS bundle (which embeds the Web Worker via Vite `?worker&inline`) are loaded into the browser, **zero network requests occur** during import, masking, verification, or export. Enforced by `connect-src 'none'`.
- **Not yet implemented (permanently installable offline app):** Closing the tab or restarting offline requires either (a) a versioned, integrity-verified **Service Worker + Web App Manifest** with explicit cache updates (note: incompatible with `Cache-Control: no-store` for the shell assets), or (b) a **signed local desktop/packaged bundle** opening static files locally.
