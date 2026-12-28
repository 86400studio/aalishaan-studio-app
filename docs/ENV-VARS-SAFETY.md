# ENV-VARS-SAFETY.md — Environment Variables, In Plain English

The rules for handling configuration values and secrets on Aalishaan Studio. Read this once before touching any key; follow the procedures every time after.

## What env vars are

Environment variables are named values the app reads at build or run time — things like "which database URL do I talk to" or "what's the email provider's API key". They let the same code run in different environments (local, Preview, Production) with different values, and they keep secrets out of the code itself. The code references the NAME; the VALUE lives outside the repo.

## The two classes

**PUBLIC** — carries the selected framework's public prefix (for example, `NEXT_PUBLIC_*` in Next.js or `VITE_*` in Vite). Record the actual prefix in `TECH-ARCHITECTURE.md`.

- Inlined into the browser bundle **at build time**. Treat as world-readable, forever.
- Only ever: URLs, publishable/anon keys, and site config (e.g. `NEXT_PUBLIC_SITE_URL`).
- If you wouldn't print it on the homepage, it doesn't get the public prefix.

**PRIVATE** — everything else: provider API keys, secret keys, database credentials, JWT secrets.

- Read only in trusted server/build contexts defined by the locked framework.
- Never imported into browser code or passed through serialized props, HTML, logs, or error responses.

Why this matters: the prefix is not decoration — it is the boundary between "public forever" and "secret". One misprefixed key is a full leak.

## What never goes into client code

- The database secret / service-role key (it bypasses row-level security)
- Any provider API key or token (email, payments, CAPTCHA secret, rate limiter)
- Database passwords or connection strings
- JWT or session-signing secrets
- Webhook signing secrets
- Anything from a live env file that is not explicitly public

## What never gets committed

- `.env.local` or any project-specific live env file — ever. Confirm the selected filename is ignored on day one.
- Any file containing a real value — including docs, PR descriptions, and screenshots.
- The ONLY env file in git is `.env.example`: variable NAMES + safe placeholders, no real values. (Make sure `.gitignore` doesn't accidentally swallow it — whitelist with `!.env.example` if needed.)

**Never do this:** never paste a real key into a chat, a commit message, a code comment, or a "temporary" file. AI agents must not open, print, copy, or edit live env files. They verify ignore/tracked state without reading values.

## Where values live

| Context | Where the value lives |
|---|---|
| Local development | `.env.local` (gitignored, on the authorized operator's machine only) |
| Deployed Preview / Production | `Vercel` environment/secret settings, scoped per environment |

Same names everywhere; environment-specific values. Never copy a Production value into Preview.

## The change procedure (new or updated var)

1. Add the NAME (never the value) to `.env.example` and note it in the architecture doc, marked public or server-only.
2. The authorized owner sets the real value in the hosting/secret dashboard for each environment and in the ignored local env file where needed.
3. **Redeploy.** Existing deployments do not pick up changed values — and public values are baked in at build time, so they require a fresh build to take effect.
4. Verify the feature actually works on the deployed site, not just locally.

## The leak procedure

1. **Rotate the key immediately** at the provider. Do this FIRST — before any cleanup, before investigating how it happened.
2. The authorized owner updates the new value in every affected host environment and local machine; redeploy.
3. Then clean up: remove the value from wherever it leaked and fix the process that let it happen.
4. Record the incident in the decision/status log.

Why rotation comes first: git history, forks, caches, and screenshots are forever — the key was compromised the moment it was exposed. Scrubbing history is not a fix; a dead key is.

## Quick reference

| Value type | NAME | Public or private | Where it lives |
|---|---|---|---|
| Site URL | `NEXT_PUBLIC_SITE_URL` | Public | Local + Vercel environments (Production = D-04 domain). No code reads it yet (checked 2026-12-23), so it need not be entered for S1.8. The confirmation email's link takes the deployment's own address, `VERCEL_URL`: Vercel sets that by itself, and nobody enters it by hand |
| Supabase project URL | `NEXT_PUBLIC_SUPABASE_URL` | Public | Local + Vercel; Preview/Development → TEST project, Production → PROD project |
| Supabase publishable key | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Public | Local + Vercel; Preview/Development → TEST project, Production → PROD project |
| Supabase secret key (webhooks, worker, exports, admin server actions) | `SUPABASE_SECRET_KEY` | Private | Vercel (Sensitive), per environment; server-only contexts only |
| Razorpay key id (Checkout.js) | `NEXT_PUBLIC_RAZORPAY_KEY_ID` | Public | Test mode in Preview/local; Live only in Production (S3.3) |
| Razorpay key secret (Orders, refunds; since S1.7 also the signature of the Checkout return, and the read of an order's payments before a payment is started again) | `RAZORPAY_KEY_SECRET` | Private | Test mode in Preview/local; Live only in Production (S3.3) |
| Razorpay webhook signature (S1.7: the key the server checks every delivery to `POST /api/webhooks/razorpay` against, over the raw request bytes; read inside `src/lib/server/checkout/gate.ts` only) | `RAZORPAY_WEBHOOK_SECRET` | Private (Vercel Sensitive) | A value of its own — 16 to 300 characters without spaces, **never the key secret** — chosen by the owner and entered twice by hand: in the Vercel scope and in the Razorpay Dashboard's webhook. Test mode in Preview/local; Live only in Production (S3.3). Since S1.7 the Preview's checkout does not open without it: an order is not payable where its payment could not be confirmed. Changing it: enter the new value in both places together (a delivery signed with the other value is refused and retried by Razorpay for 24 hours) |
| Shiprocket (serviceability, shipments, tracking webhook) | `SHIPROCKET_API_EMAIL` / `SHIPROCKET_API_PASSWORD` / `SHIPROCKET_WEBHOOK_TOKEN` | Private | Test account in Preview/local; Live only in Production (S3.3) |
| Email provider — Resend (D-80; the outbox since S1.8, read in `src/lib/server/email/config.ts` only) | `EMAIL_API_KEY` / `EMAIL_FROM_ADDRESS` | Private | Preview, and the owner's git-ignored `.env.local` for the TEST proof. Production stays without them until S3.3. The Supabase Auth SMTP password is not one of these: it goes into the Supabase dashboard (S2.1, D-81) |
| The one test inbox — every email sent outside Production goes there (S1.8; the same file) | `EMAIL_TEST_RECIPIENT` | Private configuration — an address, not a secret; still never in the repository | Preview and the owner's `.env.local`; never Production. Without it no email is sent |
| Bot-protection secret | `TURNSTILE_SECRET_KEY` | Private | All environments (test keys outside Production) |
| Bot-protection site key | `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Public | All environments (test keys outside Production) |
| Rate limiting (public writes, staff login — first read at S1.2 by the sign-in throttle, which fails closed without them; read inside `src/lib/server/` only) | `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Private | TEST database outside Production |
| Worker route authentication (`/api/jobs/run`) | `CRON_SECRET` | Private (Vercel Sensitive) | A value of its own in every environment (S1.8): at least 32 characters of letters, digits and `-._~+/` (`=` only at the end) — `openssl rand -hex 32` gives one, and only a random one will do: a Preview proves itself with it, and whoever sees such a proof can guess at a chosen word without asking again. Unset, short or holding another character switches the route off. Vercel sends Production's to its own daily run |
| The Preview worker's schedule (S1.8; `.github/workflows/preview-worker.yml`) | `PREVIEW_WORKER_SHA` / `PREVIEW_CRON_SECRET` | Not secret (a commit) / Private | GitHub Actions only: a repository variable and a repository secret. The secret holds the Preview's `CRON_SECRET`; change both together, then redeploy the Preview of the commit in `PREVIEW_WORKER_SHA` (another one does not reach the schedule). The variable holds one approved commit: the last tested commit of a merged pull request, all 40 characters, never the merge commit. The script asks GitHub which Preview was built from exactly this commit, lets that Preview prove itself with a question that carries no secret, and only then sends the secrets there and nowhere else. 30 days after that build it sends nothing (`HANDOFF.md` §4) |
| Catalogue revalidation hook — `POST /api/revalidate/catalogue` (S1.4; read in `src/lib/server/catalogue-revalidation.ts` only) | `CATALOGUE_REVALIDATION_SECRET` | Private (server-only) | Vercel Preview, and Production with a value of its own when the hook should be live there; the owner's git-ignored `.env.local` holds the Preview value for the trusted caller. At least 32 characters of letters, digits and `-._~+/` (`=` only at the end) — `openssl rand -hex 32` gives one; unset, short or holding another character disables the hook |
| Checkout enablement (`off` / `test` / `live`, with `business_rules.sales_open`; read inside `src/lib/server/checkout/` only since S1.6) | `SALES_MODE` | Private (server-only config, not a secret) | `off` in Production and Development; `test` in Preview since 2026-11-11 (S1.6, D-63); `live` only at S3.4 |
| Order-confirmation link key (S1.6, D-61 — the link is derived from it and a per-order salt; read inside `src/lib/server/checkout/` only) | `ORDER_TOKEN_SECRET` | Private (Vercel Sensitive) | A value of its own per environment: Preview since 2026-11-11; Production at S3.3. Generated locally by the owner; never typed into a chat or the repository |
| Error tracking and source maps | `SENTRY_DSN` / `NEXT_PUBLIC_SENTRY_DSN` / `SENTRY_AUTH_TOKEN` | Private / Public / build-only | One Sentry project for every environment (D-23); events are tagged `development` / `preview` / `production` from Vercel's `VERCEL_ENV`. The owner enters the DSN in Vercel Preview and Production (Development optional); `SENTRY_AUTH_TOKEN` only in the Preview and Production build scopes |
| Source-map upload target | `SENTRY_ORG` / `SENTRY_PROJECT` | Build-only, not secret | Vercel Preview and Production builds (S0.1) |
| ~~Temporary Sentry test route (S0.1)~~ — retired at S0.2 (2026-09-25): route removed; the owner reports both Vercel entries deleted | ~~`SENTRY_TEST_TOKEN`~~ | — | — |
| Supabase project refs — the trusted identity guard of the privileged client, the health route and the fixture tools (S0.2; of the proof route too until S1.1 removed it) | `SUPABASE_TEST_PROJECT_REF` / `SUPABASE_PROD_PROJECT_REF` | Private configuration, **not secret** (identifiers; no public prefix) | Both names in every Vercel scope and in `.env.local`; never derived from a URL or a key |
| ~~Preview-only proof route `POST /api/setup-proof` (S0.2 → removed and revoked by S1.1)~~ — **retired by S1.1 on 2026-10-05**: route, helper, tests and `pnpm test:preview-proof` removed; no application code reads the name (nothing under `src/`, `scripts/` or `.github/`); the owner deleted the Preview entry on 2026-10-02 and confirmed it on 2026-10-06, names only; the owner's local env file does not contain it (`PROJECT-STATUS.md` §5 #7). Still named where S1.1 may not remove it, as recorded follow-ups: the Playwright harness's local-mode guard (`tests/e2e/harness/target.ts`, which reads it and refuses to run while it is set), three unit suites, `eslint.config.mjs` and the `.env.example` placeholder | ~~`S0_2_PROOF_TOKEN`~~ | ~~Private (server-only)~~ | ~~Preview scope only and the owner's trusted proof process; at least 32 random characters; never Production or Development~~ — none |
| Launch Gate and morning-check harness; Preview protection bypass | `PLAYWRIGHT_BASE_URL` / `VERCEL_AUTOMATION_BYPASS_SECRET` | Private (CI / server-only) | GitHub Actions secrets, the local shell or the owner's git-ignored `.env.local` only (every harness command loads that file, the shell wins); the bypass secret goes only to the exact validated Preview origin (S0.2; since 2026-12-26 after that Preview has proven itself with its `CRON_SECRET`, D-90) and, since S1.8, by the workflow "Preview worker" to the one Preview that GitHub's deployment record names for the commit in `PREVIEW_WORKER_SHA`, after that Preview has proven itself; it also stands in the address of Razorpay's Test Mode webhook (D-17; `HANDOFF.md` §4); never in a log, trace or report |
| Harness inputs (S0.2) | `PLAYWRIGHT_CANDIDATE_SHA` / `PLAYWRIGHT_TARGET_MODE` | Not secret | GitHub Actions variables / local shell only |
| Harness — deployment-evidence read (S0.2; optional) | `GITHUB_TOKEN` | Private (read-only; optional) | Local shell or GitHub Actions' own token only; only raises the GitHub API rate limit for the public deployment record; never required, never printed. Since S1.8 the workflow "Preview worker" uses GitHub Actions' own token for the same read (`contents: read`, `deployments: read`) |
| Harness — the three TEST staff fixtures (S1.2): obviously-fake `@example.test` addresses and their passwords; created on TEST only by `pnpm db:test:staff-users --apply`; the Playwright auth-setup project signs in as them and keeps each TOTP secret under the git-ignored `.auth/` folder, never in an env file | `E2E_STAFF_OWNER_EMAIL` / `E2E_STAFF_OWNER_PASSWORD`, `E2E_STAFF_OPERATIONS_EMAIL` / `E2E_STAFF_OPERATIONS_PASSWORD`, `E2E_STAFF_SUPPORT_EMAIL` / `E2E_STAFF_SUPPORT_PASSWORD` | Private (the passwords) | The owner's git-ignored `.env.local` only (GitHub Actions secrets only if a credentialed workflow is ever designed); never a Vercel variable of this app; the app never reads them |

These are this project's names (`TECH-ARCHITECTURE.md` §6 is authoritative and `PROJECT-STATUS.md` §9 mirrors it; names are proposed until S0.1/S0.2 make them real). Never fill a value into this document.

Next step → record the selected host/env model in `docs/TECH-ARCHITECTURE.md`; use `docs/SUPABASE-VERCEL-SETUP.md` only when that profile is selected.
