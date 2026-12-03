# Accounting Client Portal (OD-1)

Multi-tenant SaaS: each accounting firm gets an isolated workspace where staff manage clients,
documents and invoices; clients sign in to their firm's portal to upload documents and pay invoices.
Firms pay per accountant seat.

## Stack

Deno 2 · Fresh 2 · Postgres (Neon) + Drizzle ORM · Better Auth (magic link for clients, passwords
for staff) · R2 (M2) · Stripe (M3/M4).

## Tenancy model (M1)

- Shared schema, `firm_id` on every tenant-owned table, composite primary keys `(firm_id, id)` and
  composite foreign keys so cross-tenant references are impossible at the schema level.
- Tenant context is resolved from the authenticated session (never from a URL parameter alone) by
  the tenant middleware; all data access runs inside transactions that set `app.firm_id` /
  `app.user_id` with `SET LOCAL`.
- Fail-closed Postgres RLS as a second net: `FORCE ROW LEVEL SECURITY` plus policies keyed on the
  transaction context. Unset context → zero rows.
- The app connects as a **non-superuser** role (`portal_app` locally/CI); superusers bypass RLS
  entirely.
- CI runs the invariant audit (`src/db/audit.ts`): any tenant table without `firm_id`, an enforced
  policy, or `FORCE RLS` fails the build.

## Local development

Requires Postgres on localhost. Defaults match the test database:

```
createdb portal_test   # or use an existing instance and adjust env
deno task db:migrate   # MIGRATION_DATABASE_URL (superuser/owner) + ensures portal_app role
deno task dev          # DATABASE_URL should be the portal_app role URL
```

Env vars: `DATABASE_URL` (app role), `MIGRATION_DATABASE_URL` (owner, optional), `APP_URL`,
`AUTH_SECRET`, `PORT`. Rate-limit overrides `RATE_LIMIT_AUTH_PER_MINUTE`,
`RATE_LIMIT_UPLOAD_PER_MINUTE`, `RATE_LIMIT_PAYMENT_PER_MINUTE` exist for tests only — leave them
unset in production (defaults in `src/lib/ratelimit.ts`).

Operations (deploying, health endpoints, log correlation, webhook triage): see
[docs/RUNBOOK.md](docs/RUNBOOK.md).

## Tasks

```
deno task lint    # deno lint
deno task check   # deno check (types)
deno task test    # deno test against real Postgres (RLS exercised)
deno task fmt     # deno fmt
```

## Milestones

- **M1** — tenancy & auth: schema, firm signup, roles, invites with hashed single-use tokens,
  post-login routing, RLS + invariant tests.
- **M2** — documents (R2 presigned uploads, magic-byte validation).
- **M3** — invoices & Stripe Connect direct charges.
- **M4** — seat billing.
- **M5 (this PR)** — hardening: audit-trail invariants (no state change without an event row),
  per-firm rate limits on auth/upload/payment, liveness + DB-readiness endpoints, structured JSON
  logging with request-id correlation, container + Fly.io deploy config, operations runbook, staff
  preview/download under review, and the review-queue Actions layout fix.
