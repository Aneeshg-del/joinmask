# Cloudflare Pages Deployment & Verification Runbook

> **Status:** Prepared only — **do not deploy** until maintainer approves public launch.

## 1. Build Configuration

JoinMask is a pure static Vite production bundle with **zero runtime environment secrets**, **zero backend**, and **zero runtime third-party dependencies**.

| Setting | Value |
| --- | --- |
| **Git repository** | `Aneeshg-del/joinmask` |
| **Production branch** | `main` |
| **Framework preset** | `None` (or `Vite`) |
| **Build command** | `npm ci && npm run build && npm run verify:dist` |
| **Build output directory** | `dist` |
| **Node.js version (`NODE_VERSION`)** | `22` (matches `engines.node`: `^22.12.0 \|\| ^24.0.0 \|\| >=26.0.0`) |
| **Runtime environment secrets** | **None required** (do not add any API keys or secrets) |

## 2. Automatic Security Headers (`dist/_headers`)

Vite copies `public/_headers` directly into `dist/_headers` during `npm run build`, and `npm run verify:dist` asserts `dist/_headers` and `dist/index.html` exist.

Cloudflare Pages applies `dist/_headers` automatically, enforcing:
- `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self'; worker-src 'self' blob:; connect-src 'none'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'none'`
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: no-referrer`
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()`
- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`
- `Cross-Origin-Resource-Policy: same-origin`
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `Cache-Control: no-store`

## 3. Post-Deploy HTTP Header Verification

Replace `<DEPLOY_URL>` with the actual Cloudflare Pages URL:

```bash
curl -sSI https://<DEPLOY_URL>/ | grep -iE '^(HTTP/|content-security-policy|x-frame-options|x-content-type-options|referrer-policy|permissions-policy|cross-origin-|strict-transport-security|cache-control)'
```

**Acceptance criteria:**
- Returns `HTTP/2 200` (or `HTTP/1.1 200`).
- `content-security-policy` contains `connect-src 'none'`, `frame-ancestors 'none'`, `form-action 'none'`, and `worker-src 'self' blob:`.
- `x-frame-options: DENY`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, and `cache-control: no-store` are present.
- `cross-origin-opener-policy: same-origin`, `cross-origin-embedder-policy: require-corp`, and `cross-origin-resource-policy: same-origin` are present.

## 4. Zero-Network-Request Acceptance Check

1. Open `https://<DEPLOY_URL>/` in a fresh browser window with DevTools → **Network** tab open (enable **Preserve log**).
2. Confirm initial load fetches **only 3 same-origin assets** (`/` document, `/assets/index-*.js`, `/assets/index-*.css`) — zero third-party requests, fonts, CDNs, or analytics.
3. Switch DevTools → **Network** throttling to **Offline**.
4. Click **Try Synthetic Sample (1-click demo)**.
5. Walk through **Relationships → Masking → Verify → check all 3 acknowledgments → Re-verify & Apply → Export**.
6. Download all 3 masked CSV files and the shareable JSON report.
7. **Acceptance criteria:**
   - **0** external network requests, **0** failed requests, **0** console errors (only same-origin `blob:` inline-worker URLs appear during verification).
   - Shareable JSON report omits `runFingerprint`, user table/column/domain names, null marker strings, file paths, and raw source values.
   - Unchecking any acknowledgment immediately clears downloadable CSV buttons and flips review status back to `BLOCKED`.
   - Note: Current build processes offline **after** initial assets load; it is not yet a permanently installable offline app across tab reloads.

## 5. Manual Safari Smoke-Test Checklist (macOS)

Run manually in Safari `27.3` (no system-wide settings required):

1. Open `http://127.0.0.1:4189/` (or `<DEPLOY_URL>`). Open **Develop → Show Web Inspector → Network & Console**.
2. Click **Try Synthetic Sample (1-click demo)** — confirm `customers` (40r), `orders` (80r), `support_tickets` (50r) appear.
3. Confirm **Relationships** ER map renders cleanly with confirmed mint edges and dashed amber coincidental-overlap suggestions.
4. Confirm **Masking** rules show `[DROPPED]` phone, redacted email/name, `customers.customer_id` locked domain, and neutralized `'=SUM(A1:A2)` preview.
5. Disconnect network (or enable Airplane Mode / disable Wi-Fi) **after** the page loads.
6. Run **Verify** — confirm `Integrity: PASS`, `Masking Review: BLOCKED`, `0` downloads. Check all 3 acknowledgment scopes → **Re-verify & Apply** → confirm **Export** allows downloading all 3 CSVs + shareable JSON (`runFingerprint` absent).
7. Return to **Verify**, uncheck 1 acknowledgment → confirm downloads are immediately revoked (`BLOCKED`).
8. Verify Web Inspector Console shows **0** errors and Network shows **0** external requests.
