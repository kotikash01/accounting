# Operations Runbook (M5)

How to deploy, verify, and triage the OD-1 client portal. The README covers development; this covers
the running service.

## Deployment topology

- **Runtime**: one Deno 2 container (`Dockerfile`), Fly.io (`fly.toml`) with Cloud Run as the
  compatible alternative. Deno Deploy is NOT a target — the platform sunsets in April 2027.
- **Database**: Neon PostgreSQL. The app connects as the restricted `portal_app` role (RLS enforced,
  no DDL). Migrations run through the OWNER connection as a release step — never from the app
  container.
- **Storage**: Cloudflare R2 (S3-compatible). Presigned PUT for client uploads, presigned GET
  (inline or attachment) for downloads.
- **Payments/billing**: Stripe — Connect Express direct charges for invoice payments (M3), Stripe
  Billing per-seat subscriptions (M4).

## Deploying

```sh
# 1. Migrations (release step, owner connection):
DATABASE_URL="$MIGRATION_DATABASE_URL" deno task db:migrate

# 2. Build and push the image (from the repo root):
docker build -t registry.fly.io/accounting-portal-od-1:latest .

# 3. Secrets (one-time, then on rotation):
fly secrets set DATABASE_URL=... APP_URL=... AUTH_SECRET=... \
  STRIPE_SECRET_KEY=... STRIPE_WEBHOOK_SECRET=... \
  S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
  S3_ENDPOINT=... S3_BUCKET=...

# 4. Deploy:
fly deploy
```

Never set `MIGRATION_DATABASE_URL` in the container: the app role must not be able to alter schema.

## Health endpoints

| Path             | Meaning                                                    | Failure action                                                                                   |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `/healthz`       | Process is up (liveness). Never touches the DB.            | Orchestrator restarts the machine.                                                               |
| `/healthz/ready` | DB accepts queries through the app's own pool (readiness). | Machine is pulled from routing; NOT restarted — a DB outage must not cascade into restart loops. |

The deploy probe is `/healthz/ready` — a deploy that cannot reach the DB does not take traffic.

## Logs and correlation

One structured JSON line per request: `ts`, `level`, `event`, `request_id`, `method`, `path`,
`status`, `duration_ms` (plus event-specific fields). The `x-request-id` response header matches the
log line — ask for the `request_id` when triaging a user report and pull exactly that request's
line. `rate_limited` warn lines carry the scope and Retry-After.

Readiness failures log `readiness_failed` with the underlying error — that line is the first place
to look when `/healthz/ready` goes 503.

## Rate limits

Fixed-window counters in-process (single-instance topology; a multi-instance deployment moves them
behind Postgres — the call sites do not change). Keyed per firm for firm-scoped endpoints (one
abusive firm cannot starve another) and per IP for unauthenticated auth endpoints:

| Scope   | Default | Covers                                                    |
| ------- | ------- | --------------------------------------------------------- |
| auth    | 10/min  | login, signup, magic-link requests, invitation redemption |
| upload  | 20/min  | presigned upload start/complete/resubmit                  |
| payment | 6/min   | checkout-session creation (per firm)                      |

A rejected request does not deepen the count. 429 responses carry `Retry-After`. Overrides via
`RATE_LIMIT_<SCOPE>_PER_MINUTE` (tests use this; production should leave the defaults).

## Stripe webhooks

Only signature-verified events are processed; replays are exact no-ops (idempotent by event id).
Triage: if a payment landed in Stripe but the invoice did not move, check the webhook endpoint's
delivery logs for a signature failure or a non-2xx response, then reconcile with
`deno task billing:reconcile`.

## Triage quick reference

- **503 on every request** — readiness failing: check `readiness_failed` log lines; verify Neon
  reachability from the region.
- **429 reports from one firm** — expected under the table above; verify the scope in the warn line
  matches the endpoint in the complaint.
- **Upload fails with a storage error** — verify the R2 credentials and bucket; presign failures log
  with the `request_id`.
- **Billing drift** — run `deno task billing:reconcile`; it compares the local firm billing snapshot
  against Stripe and reports deltas.
