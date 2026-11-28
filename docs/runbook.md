# Runbook

How MandapamBook is deployed, checked, rolled back and kept healthy. It is hosted on
[Render](https://render.com) from immutable GHCR images (see [Hosting on Render](#hosting-on-render));
the deploy workflow points each Render service at the new image through its deploy hook.

## Components

| Component      | Image / command                                                                   | Scale | Notes                                                                                                                                                                                                                       |
| -------------- | --------------------------------------------------------------------------------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API            | `ghcr.io/<owner>/mandapambook-api:<sha>` (lowercase), `node dist/server.js`       | 2+    | Stateless; behind a TLS-terminating proxy (`TRUST_PROXY_HOPS=1`)                                                                                                                                                            |
| Worker         | same image, `node dist/worker.js`                                                 | 1+    | Sweep (holds, completion, refunds, payouts, uploads) and email delivery. An advisory lock keeps sweeps from overlapping, so extra workers are safe. Without a worker (free tier), set `RUN_JOBS_IN_PROCESS=true` on the API |
| Web            | `ghcr.io/<owner>/mandapambook-web:<sha>`                                          | 1+    | nginx, non-root, strict CSP                                                                                                                                                                                                 |
| Postgres       | managed (Neon)                                                                    |       | Pooled URL for the app, **direct** URL for migrations                                                                                                                                                                       |
| Redis          | Render Key Value (staging: internal `redis://`, `noeviction`), or TLS `rediss://` |       | Rate limits and token revocation. Rebuildable: losing it only resets counters                                                                                                                                               |
| Object storage | S3-compatible, private bucket                                                     |       | Presigned uploads/downloads only                                                                                                                                                                                            |

## Environments and the pipeline

`.github/workflows/deploy.yml`, on every push to `main`:

1. **Build once.** API and web images are pushed to GHCR tagged with the commit SHA (with
   provenance and SBOM). The API image carries `APP_VERSION=<sha>`, reported by `/health`.
2. **Staging.** Migrations run as a separate step (`node dist/db/migrate.js` with
   `MIGRATION_DATABASE_URL`), each Render service's deploy hook is called with the new image, then the job waits until `/health`
   reports the new version **and** `/ready` passes (up to 10 minutes).
3. **Production.** The same images and steps, after approval by a required reviewer of the
   `production` environment.

Configure once per environment (Settings → Environments):

| Kind            | Name                        | Value                                                                      |
| --------------- | --------------------------- | -------------------------------------------------------------------------- |
| secret          | `MIGRATION_DATABASE_URL`    | Direct (non-pooled) Postgres URL                                           |
| secret          | `RENDER_DEPLOY_HOOK_API`    | The API service's deploy hook URL (Render → service → Settings)            |
| secret          | `RENDER_DEPLOY_HOOK_WEB`    | The web service's deploy hook URL                                          |
| secret          | `RENDER_DEPLOY_HOOK_WORKER` | Optional; only with a separate worker service                              |
| variable        | `API_BASE_URL`              | The API's public URL, e.g. `https://mandapambook-api-staging.onrender.com` |
| production only | Required reviewers          | The approval gate                                                          |

Runtime secrets (`ACCESS_TOKEN_KEYS`, `REFRESH_TOKEN_KEYS`, `CSRF_SECRET`, `OTP_SECRET`,
`FIELD_ENCRYPTION_KEYS`, `RAZORPAY_*`, `SMTP_URL`, `S3_*`, `DATABASE_URL`, `REDIS_URL`) live
in the host's secret store, never in the repository. The API refuses to start in production
with unsafe settings: http origins, console or file email, memory storage, mock payments,
`rzp_test_` keys, non-TLS Redis.

Staging runs with `NODE_ENV=production` and `APP_ENV=staging`. It keeps all of those rules
with two exceptions. The mock gateway (with the TEST MODE banner) and `rzp_test_` keys are
allowed, and `rzp_live_` keys are refused. Plain `redis://` is also allowed, for a host's
private-network Redis such as Render Key Value's internal URL, which never leaves that
network. If `APP_ENV` is unset, the strict production rules apply, so a missing variable can
never loosen production.

## Hosting on Render

Each environment is two **image-backed web services** (Render's free plan), both pulling from
GHCR with a registry credential (a GitHub token with `read:packages`, until the packages are
made public). Put them in the same region as the environment's database (staging: Virginia,
next to Neon us-east-1).

| Service                  | Image                                    | Port | Health check | Key settings                                                                                                                      |
| ------------------------ | ---------------------------------------- | ---- | ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `mandapambook-api-<env>` | `ghcr.io/<owner>/mandapambook-api:<sha>` | 4000 | `/health`    | `NODE_ENV=production`, `APP_ENV=staging` (staging only), `RUN_JOBS_IN_PROCESS=true`, `PORT=4000`, plus every runtime secret above |
| `mandapambook-web-<env>` | `ghcr.io/<owner>/mandapambook-web:<sha>` | 8080 | `/`          | `API_UPSTREAM=https://mandapambook-api-<env>.onrender.com`, `STORAGE_ORIGIN`                                                      |

- **No worker service on the free plan.** Render has no free background workers, so the API
  runs the sweeps itself (`RUN_JOBS_IN_PROCESS=true`). On a paid plan, add a worker
  (same image, command `node dist/worker.js`) and set `RENDER_DEPLOY_HOOK_WORKER`; the
  sweep's advisory lock keeps them from overlapping.
- **The web service proxies `/api` over the API's public URL.** Free services can't receive
  private-network traffic. nginx sends the upstream's own `Host` (so Render routes to the
  API), SNI, and verifies the certificate. `CORS_ORIGINS` and `APP_BASE_URL` are the web
  service's `https://…onrender.com` URL.
- **Client IPs** (rate limits and audit logs) don't come from counting `X-Forwarded-For` hops.
  Measured on staging, the browser's IP is 7 hops back through the web app, but only 2 when
  the API is called directly. Any count that fits one path lets direct callers forge their IP.
  Instead:
  - API: `CLIENT_IP_HEADER=cf-connecting-ip`. Render's Cloudflare edge overwrites it and
    rejects client-sent values (forged ones get a 403).
  - API and web: the same `PROXY_SHARED_SECRET`. nginx sends the browser's IP in
    `X-MB-Client-IP` with the secret, and the API trusts that header only when it matches.
  - The API logs the resolved address as `clientIp`. Check it shows real visitor IPs.
- **Only through the domain** (keeps everyone behind Cloudflare's protection):
  - API `ONLY_VIA_WEB_PROXY=true`: the API answers only requests that carry
    `PROXY_SHARED_SECRET` (forwarded by the web nginx). Direct calls to `…-api-….onrender.com`
    get 403, except `/health` and `/ready` (Render's check and the deploy pipeline).
  - Web `CANONICAL_HOST=mandapambooking.in`: visits to `…-web-….onrender.com` get a 301 to the
    domain, except `/api/v1/payments/webhooks/` (Razorpay doesn't follow redirects) and
    `/healthz`. Set the web service's health check path to `/healthz`.
  - Roll back: set either to `false`/empty and redeploy with the running image.
- **Free services sleep** after 15 minutes idle and take about a minute to wake; sweeps pause
  while asleep. Expired holds still free their slot on the next request, and queued email is
  sent after waking. Fine for staging; production needs paid instances.
- **Changing an environment variable needs a deploy, and the deploy must name the image.**
  A restart keeps the old variables. A plain "deploy latest" uses the image saved on the
  service, which the pipeline's deploy hooks do not update, so it can roll back to an old
  release. Deploy with the running version's image instead (Render API:
  `POST /v1/services/<id>/deploys` with `{"imageUrl": "ghcr.io/<owner>/mandapambook-api:<sha>"}`),
  then check `/health` reports that version.
- **Custom domains:** a GoDaddy-style registrar needs `A @ 216.24.57.1` and
  `CNAME www <service>.onrender.com`, with no AAAA records. Render adds the www redirect and
  the TLS certificate. Add the domain to the API's `CORS_ORIGINS` and to the bucket's CORS
  rules, and set `APP_BASE_URL` once the domain serves the site.
- **Email on free services:** Render's free instances block outbound SMTP on ports 25, 465
  and 587, so sends time out. Use the provider's alternative port; staging uses Brevo on
  `smtp://<login>:<key>@smtp-relay.brevo.com:2525` (URL-encode the `@` in the login as `%40`),
  sending from `noreply@mandapambooking.in`, a domain authenticated in Brevo. Brevo SMTP keys
  expire on their set date or after 90 days without sending.

## Health checks

| Endpoint      | Meaning                                                                | Use for                       |
| ------------- | ---------------------------------------------------------------------- | ----------------------------- |
| `GET /health` | Process is running; returns `version` (short commit)                   | Liveness probe, rollout check |
| `GET /ready`  | Postgres and Redis respond within 2 s (503 with check names otherwise) | Readiness probe               |

Neon suspends idle computes. The first `/ready` after a long idle period can fail while the
compute wakes (about 1–3 s). Probes should allow 2–3 failures before acting.

### Uptime alerts

Use a free external monitor (UptimeRobot, Better Stack) so you hear about an outage before
customers do:

1. Create an HTTP monitor for `https://<web host>/api/v1/status` every 5 minutes, alerting by
   email after 2 failures. It goes through the web proxy to the API, so it checks both.
2. Optionally, a keyword monitor on `https://<api host>/ready` expecting `"status":"ready"`
   (database and Redis).

**Do not monitor the free Render staging services every 5 minutes.** Pings keep them awake
around the clock. Two free services awake all month need about 1,490 instance hours, twice
the 750 free hours per workspace, after which Render suspends them. Monitor production (paid
instances never sleep); for staging, check by hand or at most hourly.

### System health and alerts

**Admin → Dashboard → System health** shows the last booking email sent, emails failed in
the last 24 hours, emails waiting, the SMTP key expiry, and whether error tracking is on.
Every hour the API emails `ADMIN_NOTIFY_EMAIL`:

- weekly, from 30 days before `SMTP_KEY_EXPIRES_AT`. Create a new key, update `SMTP_URL`
  and `SMTP_KEY_EXPIRES_AT`, and redeploy. Brevo keys also stop after 90 days without
  sending.
- at most daily, when booking emails failed after every retry in the last 24 hours.

Each alert claims a row in `platform_settings` (`alert_last_sent:*`), so several instances
never send it twice.

### Error tracking (Sentry, optional)

Off until `SENTRY_DSN` is set. Create a free Sentry project (Node.js), put its DSN in
`SENTRY_DSN` on the API, and redeploy. Unexpected 5xx errors are reported with their
`correlationId`. IP addresses, cookies, headers, request bodies and user data are never
sent. When you turn it on, add Sentry to the processors listed in the Privacy Policy.

## Backups and restore drill

Neon keeps a history of every change and can restore to any moment inside its window:
**6 hours on the free plan**. Production needs a paid plan with a window of 7 days or more,
or daily `pg_dump` backups to storage. Restoring creates a branch from a past moment; the
live branch is untouched.

1. In Neon (or with its API), create a branch from the database branch with
   `parent_timestamp` set just before the problem, a read-only compute, and `expires_at` a
   few hours ahead so it deletes itself.
2. Check it: row counts and a few known records, such as a booking reference and the last
   audit entry.
3. To recover some data, copy the rows you need from the restore branch. To roll the whole
   database back, use Neon's **Restore** on the live branch to that timestamp; it keeps a
   backup of the state it replaces.

**Drill, 25 Nov 2026 (staging):**

- **What:** restored `br-red-base-bc3tlnpl` as of 19:32 UTC to a read-only branch that expired
  by itself.
- **Result:** users (22), venues (146), bookings (2), payments (2), audit entries (38) and
  webhooks (1) all matched the live data at that moment, and booking MB-PGN6U5 was
  CONFIRMED in both. The branch was ready in about 20 seconds.
- **Next:** repeat every quarter and after any change to the database plan.

## Production in test-payments mode

Production runs on the real domain with **Razorpay test keys only**, so everything can be
tested end to end without real money:

| Setting (API)      | Value                                                                        |
| ------------------ | ---------------------------------------------------------------------------- |
| `PAYMENTS_MODE`    | `test`. The API refuses to start if any setting holds an `rzp_live_` key.    |
| `PAYMENT_PROVIDER` | `razorpay`, with `rzp_test_` keys and a **separate** test webhook and secret |
| `SEO_INDEXING`     | `false`, until real venues are listed                                        |
| Web `ROBOTS_TAG`   | `noindex, nofollow`                                                          |

The site shows the TEST MODE banner, and "Test payments only – no real money is charged"
next to Pay.

**Going live later:**

1. Complete Razorpay KYC.
2. Create a live webhook with a **new** secret.
3. Set `PAYMENTS_MODE=live` and the live keys.
4. Set `SEO_INDEXING=true` and an empty `ROBOTS_TAG` once real venues replace the test ones.

### Rollback plan for the production launch

| What went wrong                | Undo                                                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bad release                    | Redeploy the previous image (Rolling back, below), or in Render deploy the previous image by URL                                                                                                      |
| Bad migration or data          | Neon: restore the production branch to the restore point taken just before the migration (Backups and restore drill, above)                                                                           |
| Domain or DNS                  | In Cloudflare, point `@` and `www` back. If the nameserver move itself is the problem, switch the nameservers in GoDaddy back to `ns07`/`ns08.domaincontrol.com`; the old GoDaddy records stay there. |
| Email stops after the DNS move | Re-check the MX (ImprovMX), `brevo*._domainkey` CNAMEs, `brevo-code` TXT, SPF and `_dmarc` in Cloudflare, all **DNS only** (grey cloud)                                                               |
| Anything during testing        | Turn on maintenance mode in Admin → Settings                                                                                                                                                          |

No real money can move in this mode, so a rollback never involves refunds.

## Rolling back

Images are immutable and every deploy is a commit SHA.

1. Find the last good SHA (the previous successful Deploy run, or `git log main`).
2. Actions → **Deploy** → _Run workflow_. Set `image_tag` to that SHA and leave **run_migrations off**.
3. Staging redeploys, then production after approval. The smoke test confirms `/health`
   reports the old SHA.

This works because migrations are **expand-only** within a release. Columns and tables are
added, never dropped or renamed, in the same release that starts using them. The previous
image therefore runs against the newer schema. Removing anything (_contract_) happens in a
later release, once no deployed image uses it.

A faulty migration is never edited or reverted in place. Write a new corrective migration and
ship it through the pipeline. Neon branches or point-in-time restore are the last resort for
data damage. Restore into a new branch, verify it, then switch `DATABASE_URL`.

## Migrations

- Generate: `pnpm --filter @mandapambook/api db:generate --name=<what>`. Review the SQL, add
  data back-fills by hand, and keep each migration expand-only.
- CI checks the migrations against the schema (no drift) and applies them plus the seed to
  an empty database twice.
- Apply: done by the pipeline. Manually, run `node dist/db/migrate.js` with
  `MIGRATION_DATABASE_URL` set, from the image.
- Migrations take locks. For large tables use `CREATE INDEX CONCURRENTLY` in its own migration
  and back-fill in batches.

## Rotating secrets

| Secret                          | How                                                                                                                                                                          | Effect                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Access / refresh token keys     | `node scripts/generate-secrets.mjs --rotate`. **Prepend** the new `kid:key` to the ring, deploy, and remove the old key after the token TTL (15 min access, 30 days refresh) | No sign-outs                                                                      |
| `FIELD_ENCRYPTION_KEYS`         | Prepend a new key. New writes use it and old rows still decrypt. Remove the old key only after re-encrypting                                                                 | No downtime                                                                       |
| `CSRF_SECRET`, `OTP_SECRET`     | Replace and deploy. **`OTP_SECRET` also protects admins' two-step backup codes:** after replacing it, every admin gets new backup codes on the Account page                  | In-flight forms and OTPs fail once and are retried; old backup codes stop working |
| Payment keys and webhook secret | Create new ones in the gateway, update secrets, deploy, revoke the old                                                                                                       | Brief window; webhooks are retried by the gateway                                 |
| Database / Redis passwords      | Rotate in the provider, update `DATABASE_URL` / `MIGRATION_DATABASE_URL` / `REDIS_URL`, deploy                                                                               | Rolling restart                                                                   |

A suspected leak means rotate first, investigate second. The audit log (`/admin/audit`)
shows who did what.

## Two-step sign-in for admins

Admin and super admin accounts sign in with their password **and** a 6-digit code from an
authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…). Customers,
owners and staff are not affected.

- **First sign-in** after this was switched on (or after being made an admin): the sign-in
  page shows a QR code. Scan it, type the code, then save the 10 backup codes shown once.
- **Every sign-in after that:** password, then the code from the app. Each code works once.
- **Phone not to hand:** type a backup code instead (each works once; the admin is emailed).
  New codes: Account page → Two-step sign-in → "Get new backup codes".
- **Admin lost both phone and backup codes:** a super admin opens Admin → Users and
  clicks "Reset two-step" on that person (after confirming it is really them, e.g. a call).
  They are signed out everywhere and set it up again at their next sign-in. Audited.
- **The only super admin is locked out:** run this in the Neon SQL editor (staging branch),
  replacing the email, then sign in and set it up again:

  ```sql
  UPDATE users SET totp_secret_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL
  WHERE email = 'you@example.com' AND role = 'SUPER_ADMIN';
  DELETE FROM mfa_recovery_codes
  WHERE user_id = (SELECT id FROM users WHERE email = 'you@example.com');
  ```

- Sessions that were open before this was switched on end at their next refresh (within 15
  minutes), and admins sign in again with a code.
- `ADMIN_TWO_STEP` cannot be turned off in production (the API refuses to start); it is off
  only in the API's integration tests that are not about it.
- The authenticator keys are encrypted with `FIELD_ENCRYPTION_KEYS`: when rotating, keep the
  old key in the ring, or admins must be reset and set up again.

## Incidents

| Symptom                                      | Check                                         | Action                                                                                                        |
| -------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `/ready` failing on `database`               | Neon status, connection limits                | Wait out a cold start; otherwise scale or fail over                                                           |
| `/ready` failing on `redis`                  | Render Key Value / Redis provider status      | Logins, holds and refresh fail closed. Restore Redis; nothing to recover                                      |
| Payments captured but bookings not confirmed | `webhook_events` rows with `processing_error` | Fix the cause; the gateway retries. The browser verify path also confirms                                     |
| Refunds stuck in `PENDING`                   | Worker logs, `refunds` table                  | The worker retries every sweep; check gateway credentials                                                     |
| Emails not arriving                          | `notifications` rows `FAILED` / `last_error`  | Fix SMTP; re-queue with `UPDATE notifications SET status='QUEUED', attempts=0, next_attempt_at=now() WHERE …` |
| Holds not expiring                           | Worker running? Advisory lock held?           | Restart the worker. Search already ignores expired holds                                                      |
| Spike of 429s                                | Rate-limit logs by key                        | Expected under abuse; tune `LIMITS` only with evidence                                                        |

## Logs

JSON lines via pino, with PII redaction. Every request carries `X-Request-Id`, and error
responses include it as `correlationId`. Search logs by that id to trace a user-reported error.
The worker logs a summary line for each sweep that did work.

## Local end-to-end tests

`pnpm e2e` runs the Playwright journeys against a separate database (`E2E_DATABASE_URL`, name
ending `_e2e`, reset each run). It starts the real API, worker and dev server, uses mock
payments, and writes emails to files. Install the browser once with
`pnpm --filter @mandapambook/e2e install-browsers`. Never run it at the same time as
the API integration tests on a shared machine.
