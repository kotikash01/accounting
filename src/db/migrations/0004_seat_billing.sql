-- 0004_seat_billing.sql — M4: per-seat Stripe Billing on the firm row.
--
-- Conventions (unchanged from 0001–0003): tenant-owned tables carry firm_id
-- with a composite PRIMARY KEY and fail-closed RLS. Nothing here creates a
-- tenant table — the M4 additions are columns on `firms` (the local
-- entitlement snapshot the app enforces) and one GLOBAL platform-config table.
--
-- Stripe is the billing system, never the authorizer (spec: Seat billing):
--   * plan / seat_limit / billing_status / grace_until live locally and are
--     what invite enforcement reads;
--   * stripe_subscription_item_id + synced_seat_quantity are the billing
--     PROJECTION (subscription-item quantity mirrors the internal count);
--   * grace_until is set by verified subscription webhooks when a payment
--     fails (past_due) — new invites freeze once the window ends, data is
--     never touched.

ALTER TABLE firms ADD COLUMN plan text NOT NULL DEFAULT 'starter';
ALTER TABLE firms ADD COLUMN stripe_subscription_item_id text;
ALTER TABLE firms ADD COLUMN synced_seat_quantity integer;
ALTER TABLE firms ADD COLUMN grace_until timestamptz;

-- Global platform config (NOT tenant-owned): which Stripe Price bills each
-- plan. Seeded from the locked placeholder config by src/lib/billing.ts —
-- enforcement never reads the amounts, only the seat numbers from plans.ts.
CREATE TABLE plan_prices (
  plan               TEXT PRIMARY KEY,
  stripe_product_id  TEXT NOT NULL,
  stripe_price_id    TEXT NOT NULL,
  seats              INTEGER NOT NULL,
  unit_amount_cents  INTEGER NOT NULL,
  currency           TEXT NOT NULL DEFAULT 'usd',
  seeded_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
