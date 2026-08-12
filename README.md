# GA4FIX

Real-user monitoring for GA4, GTM, Meta, TikTok, and 15+ other vendors, no login required — add a
site, paste one snippet, watch it live. Built to run on Render as a single persistent Node process,
which is what makes the live dashboard, background jobs, and Server-Sent Events all work without
Vercel Cron or Supabase Realtime.

## What's covered (mapped against TagDrishti's stated feature set)

| Feature | Status |
|---|---|
| Real-user tag interception (network + call-site) | ✅ `public/monitor.js` — 18 named vendors + a generic "unknown beacon" fallback for anything else that looks like an analytics/pixel request |
| Sub-2s instant alerts (HTTP error, missing param, consent) | ✅ `lib/detection.ts`, runs inline inside `/api/ingest` |
| GTM container load detection (one of their 6 layers) | ✅ watches `dataLayer` for `gtm.js`/`gtm.load`; alerts if a configured container never loads in a visitor's browser |
| Console error capture (another of their 6 layers) | ✅ `window.onerror` / `unhandledrejection`, logged as a script finding |
| 5-min statistical anomaly detection, adaptive baselines | ✅ `lib/detection.ts` + `lib/baseline.ts`, scheduled via `instrumentation.ts` |
| GTM-change-correlated probable cause | ✅ `lib/gtmDiff.ts` — polls the public container JSON every 15 min and diffs it |
| Consent Mode v2 verification | ✅ checked at ingest |
| Magecart / unknown-script + checkout detection | ✅ script inventory + per-site allowlist |
| Slack + email alerts, flood guard | ✅ `lib/alerts.ts`, env-var configured (`SLACK_WEBHOOK_URL`) |
| Live dashboard, streaming log | ✅ Server-Sent Events (`/api/stream`) — no polling, no Supabase needed |
| Revenue-at-risk on alerts | ✅ |
| Core Web Vitals capture | ✅ page-level LCP/CLS/INP via `PerformanceObserver` |
| No login, single instance | ✅ this build intentionally has none |
| Multi-client agency dashboard, white-label PDF | ❌ not built — every site is visible to anyone with the URL; add auth back before exposing this publicly to multiple clients |
| Free public audit tool (two-pass Playwright scan) | ❌ needs a headless-browser service, out of scope here |
| Ecom reconciliation (Shopify/Meta CAPI/BigQuery join) | ❌ not built |
| Synthetic journey checks | ❌ not built |
| 80+ named vendors | ⚠️ 18 named + generic fallback catches unnamed ones by URL shape, not a full named list |

## Deploy to Render

**Option A — Blueprint (fastest):**
1. Push this folder to a GitHub repo.
2. In Render: **New → Blueprint**, point it at the repo. `render.yaml` creates the web service and a
   managed Postgres database together.
3. Once both are up, open the web service's **Shell** tab and run:
   ```bash
   npm run migrate
   ```
   This applies `db/schema.sql` to the database Render just created.
4. Set `NEXT_PUBLIC_APP_URL` in the web service's environment variables to the `.onrender.com` URL
   Render gave you (or your custom domain), then redeploy.

**Option B — manual:**
1. Create a Postgres database in Render, copy its connection string.
2. Create a Web Service from the repo: build command `npm install && npm run build`, start command `npm start`.
3. Add env vars from `.env.example`, including `DATABASE_URL` from step 1.
4. After first deploy, run `npm run migrate` from the Shell tab.

## Local development

```bash
npm install
cp .env.example .env.local   # point DATABASE_URL at a local Postgres
npm run migrate
npm run dev
```

## Using it

1. Go to `/`, fill in a domain (and optionally its GTM container ID + GA4 measurement ID), submit.
2. Click **Configure** on the new site row, copy the snippet shown, paste it into that site's `<head>`.
3. Back on `/`, events start appearing in the signal log within seconds — no refresh needed.
4. Set `SLACK_WEBHOOK_URL` (Render env var, redeploy) to get alerts in Slack as they fire.

## New in this round: closing the remaining TagDrishti-parity gaps

Four things were added, with very different levels of real-world testing behind them — read the honesty notes, not just the feature names.

### 1. CMP-read integration (OneTrust, Cookiebot, CookieYes, Osano) — tested against real logic, not live credentials
`monitor.js` reads each CMP's own consent decision directly from its JS globals, independent of whether it's wired into Google Consent Mode. The valuable check this enables: `lib/detection.ts` now raises a **critical `cmp_not_wired` alert** when the CMP recorded "denied" but Google's own consent signal never reflected it — the single most common real-world consent bug, per every CMP vendor's own documentation.

### 2. Per-vendor script load time — tested, working
Real resource-timing measurements per vendor, stored in `script_timings`, shown per-site. This is **not** the same as TagDrishti's "ms added to LCP" claim — that requires cross-site comparison (pages with a tag vs without it) at a scale one deployment's traffic can't produce honestly. This is a real, direct measurement instead: how long each vendor's script actually took to load.

### 3. Synthetic journeys (Playwright) — off by default, confirmed real deploy limitation

`synthetic.js`, scheduled via `server.js` — **but only if `ENABLE_SYNTHETIC_CHECKS=true` is set**. It's off by default on purpose: this was confirmed, on a real Render deploy, to break the build entirely.

**What actually happened, so the next person doesn't repeat the same debugging cycle**: `npx playwright install --with-deps` needs `apt-get` to install Chromium's system libraries, which needs root. Render's native Node buildpack runs the build as a non-root user with no sudo password configured — the build fails with `su: Authentication failure`. This isn't a flag to tune; it's a hard platform limitation of the native buildpack.

**Two real ways to actually get this working, pick one:**

**Option A — Docker (recommended if you want this feature for real).** A `Dockerfile` is included. In Render: **Settings → Environment → Docker**, point it at this file. Docker builds run as root by default, and the base image (`mcr.microsoft.com/playwright:v1.47.0-jammy`) already has every system library Chromium needs — no `--with-deps` required at all. Then set `ENABLE_SYNTHETIC_CHECKS=true`.

**Option B — leave it off.** Everything else (real-time detection, alerts, GTM diff, duplicate detection, consent checks) runs completely fine without this. If synthetic checks aren't a priority, just don't set the env var — the default build command (`npm install && npm run build && npm run migrate`) works as-is on the native Node buildpack, no Docker needed.

**Infra requirement if you do enable it**: headless Chromium needs meaningfully more RAM than the rest of this app. Render's Free/Starter (512MB) will likely struggle or OOM — budget for at least **Standard (2GB)**.

**Confirmed limitation, from a real test, not a guess**: a synthetic check that never clicks "Accept" on a consent banner will never trigger consent-gated tags (GA4, Ads, Meta, TikTok, LinkedIn) even when they're working perfectly for real users. The code attempts common OneTrust/Cookiebot button selectors, but testing against a real site during development confirmed this **does not work universally** — some sites use custom banners no generic selector will match. That's why missing consent-gated vendors raise a `warning`, not `critical`, with an explicit note in the message rather than false confidence.

### 4. GTM OAuth for friendly tag names — built, NOT tested against real Google credentials
Unlike the three above, this piece could not be validated end-to-end — it needs real OAuth credentials I don't have access to. Before it can work at all:

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → create a project (or use an existing one)
2. **APIs & Services → Library** → enable "**Tag Manager API**"
3. **APIs & Services → Credentials** → **Create Credentials → OAuth client ID** → Application type: **Web application**
4. Add an authorized redirect URI: `https://monitoring-xf6t.onrender.com/api/gtm-oauth/callback` (use your actual deployed URL)
5. Copy the generated **Client ID** and **Client Secret**
6. Add to Render's environment variables:
   ```
   GOOGLE_OAUTH_CLIENT_ID=...
   GOOGLE_OAUTH_CLIENT_SECRET=...
   ```
7. Redeploy, then click "Connect Google Tag Manager" on a site's page — this must be done by whoever owns that GTM account, since it grants read-only access to their real container

If Google's OAuth consent screen is still in "Testing" mode (the default for a new project), only email addresses you've explicitly added as test users can complete this flow — check Google Cloud Console → OAuth consent screen → Test users if the connect button fails with an access error.

## Notes on what's simplified here vs a multi-tenant SaaS

- There's no `tenant_id` anywhere — every site is global to this deployment. Fine for monitoring your
  own portfolio; not fine for handing this URL to clients, since anyone with the link can see and pause
  everyone's sites. If you need that later, the tenant/RLS pattern from the Supabase version is the
  thing to bring back, or at minimum put this behind a shared password via middleware.
- Background jobs run via `node-cron` inside `instrumentation.ts`, which only works because Render
  keeps one Node process alive. This would silently stop working if you ever moved this specific code
  to a serverless platform (Vercel, Netlify Functions) — that's the trade you're making by choosing
  Render over Vercel here, and it's a very reasonable one for this app's shape.
- Named vendor coverage is 18 vendors via explicit URL/JS-API patterns, plus a generic fallback that
  flags any beacon-shaped request to an unfamiliar domain as `unknown:<hostname>`. Extending named
  coverage is one line per vendor in `VENDOR_PATTERNS` in `public/monitor.js`.
