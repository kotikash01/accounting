-- 0003_invoices.sql — M3: invoices, line items, state events, payment attempts,
-- Stripe webhook dedupe, Connect account linkage.
--
-- Conventions (unchanged from 0001/0002):
--  * Every tenant-owned table carries firm_id and a composite PRIMARY KEY (firm_id, id).
--  * Cross-tenant references are impossible: child tables use composite foreign keys
--    (firm_id, parent_id) -> parent (firm_id, id).
--  * RLS is the second net: FORCE ROW LEVEL SECURITY + fail-closed policies keyed on
--    current_setting('app.firm_id', true). Unset context evaluates to NULL -> zero rows.
--    Client users additionally read through their client_access rows (user-scoped
--    read policy), mirroring 0002.
--
-- Invoice state machine (spec: State machines):
--   draft -> sent -> viewed -> paid
--   draft/sent/viewed -> void (terminal, authorized; paid -> void DISALLOWED)
-- `overdue` is TIME-DERIVED (unpaid past due date), never a stored transition —
-- so "viewed then became overdue" is never lost. `paid` is set ONLY by a
-- signature-verified Stripe webhook; no UI route can set it.

CREATE TABLE invoices (
  firm_id     UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  client_id   UUID NOT NULL,
  invoice_number TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft', 'sent', 'viewed', 'paid', 'void')),
  currency    TEXT NOT NULL DEFAULT 'usd',
  due_date    DATE NOT NULL,
  total_cents INTEGER NOT NULL,
  sent_at     TIMESTAMPTZ,
  viewed_at   TIMESTAMPTZ,
  paid_at     TIMESTAMPTZ,
  voided_at   TIMESTAMPTZ,
  void_reason TEXT,
  created_by  TEXT REFERENCES "user" (id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invoices_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT invoices_firm_number_unique UNIQUE (firm_id, invoice_number),
  CONSTRAINT invoices_client_fk FOREIGN KEY (firm_id, client_id)
    REFERENCES clients (firm_id, id) ON DELETE CASCADE
);
CREATE INDEX invoices_firm_client_idx ON invoices (firm_id, client_id);
CREATE INDEX invoices_firm_status_idx ON invoices (firm_id, status);

-- Invoice line items. Contents are FROZEN AT SEND: a trigger refuses any
-- INSERT/UPDATE/DELETE once the parent invoice leaves `draft` (defense in
-- depth behind the app-level check — the app role is the only writer).
CREATE TABLE invoice_line_items (
  firm_id           UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id                UUID NOT NULL DEFAULT gen_random_uuid(),
  invoice_id        UUID NOT NULL,
  position          INTEGER NOT NULL,
  description       TEXT NOT NULL,
  quantity          NUMERIC(12, 2) NOT NULL DEFAULT 1,
  unit_amount_cents INTEGER NOT NULL CHECK (unit_amount_cents >= 0),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invoice_line_items_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT invoice_line_items_invoice_fk FOREIGN KEY (firm_id, invoice_id)
    REFERENCES invoices (firm_id, id) ON DELETE CASCADE,
  CONSTRAINT invoice_line_items_unique_position UNIQUE (firm_id, invoice_id, position)
);
CREATE INDEX invoice_line_items_invoice_idx ON invoice_line_items (firm_id, invoice_id);

CREATE FUNCTION invoice_line_items_freeze() RETURNS trigger AS $$
DECLARE parent_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT status INTO parent_status FROM invoices
      WHERE firm_id = OLD.firm_id AND id = OLD.invoice_id;
  ELSE
    SELECT status INTO parent_status FROM invoices
      WHERE firm_id = NEW.firm_id AND id = NEW.invoice_id;
  END IF;
  IF parent_status IS NULL OR parent_status <> 'draft' THEN
    RAISE EXCEPTION 'invoice contents are frozen after send (status: %)', parent_status;
  END IF;
  -- BEFORE triggers must return the row to insert; RETURN NULL here would
  -- silently cancel EVERY insert, not just frozen ones.
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER invoice_line_items_freeze_trigger
  BEFORE INSERT OR UPDATE OR DELETE ON invoice_line_items
  FOR EACH ROW EXECUTE FUNCTION invoice_line_items_freeze();

-- Append-only invoice audit: every transition lands here; rows are never
-- updated or deleted. Void reason and the actor travel on the event.
CREATE TABLE invoice_status_events (
  firm_id     UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  invoice_id  UUID NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  reason      TEXT,
  actor_id    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invoice_status_events_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT invoice_status_events_invoice_fk FOREIGN KEY (firm_id, invoice_id)
    REFERENCES invoices (firm_id, id) ON DELETE CASCADE
);
CREATE INDEX invoice_status_events_invoice_idx ON invoice_status_events (firm_id, invoice_id);

-- Payment attempts are stored SEPARATELY from invoice status (spec): an
-- attempt row is created when the client starts checkout and updated by the
-- webhook — the invoice row itself only ever moves via its state machine.
CREATE TABLE payment_attempts (
  firm_id        UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id             UUID NOT NULL DEFAULT gen_random_uuid(),
  invoice_id     UUID NOT NULL,
  stripe_session_id  TEXT,
  stripe_payment_intent_id TEXT,
  status         TEXT NOT NULL DEFAULT 'initiated'
                 CHECK (status IN ('initiated', 'succeeded', 'failed', 'canceled')),
  amount_cents   INTEGER NOT NULL,
  currency       TEXT NOT NULL,
  error_message  TEXT,
  initiated_by   TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT payment_attempts_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT payment_attempts_invoice_fk FOREIGN KEY (firm_id, invoice_id)
    REFERENCES invoices (firm_id, id) ON DELETE CASCADE,
  CONSTRAINT payment_attempts_session_unique UNIQUE (firm_id, stripe_session_id)
);
CREATE INDEX payment_attempts_invoice_idx ON payment_attempts (firm_id, invoice_id);
CREATE INDEX payment_attempts_intent_idx ON payment_attempts (firm_id, stripe_payment_intent_id);

-- Firm-side Stripe Connect (Express) linkage for DIRECT CHARGES: client
-- payments settle to the firm's account; the platform takes no cut in v1
-- (no application_fee_amount / transfer_data is ever sent).
ALTER TABLE firms ADD COLUMN stripe_connect_account_id TEXT;
ALTER TABLE firms ADD COLUMN stripe_connect_charges_enabled BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- Stripe webhook event dedupe (platform table, not tenant-owned): replayed
-- webhooks are a no-op because the event id has a PRIMARY KEY. It carries no
-- firm_id column by design — the tenant tables it may reference are reached
-- through the firm context recovered from OUR OWN signed metadata, never
-- from attacker-controlled request fields. Registered in NON_TENANT_TABLES
-- (like the Better Auth tables).
-- ---------------------------------------------------------------------------
CREATE TABLE stripe_events (
  event_id      TEXT PRIMARY KEY,
  type          TEXT NOT NULL,
  payload       JSONB,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ,
  processing_error TEXT
);

-- ---------------------------------------------------------------------------
-- Row Level Security — fail closed on all tenant-owned tables (same shape as
-- 0002): firm-staff policies keyed on app.firm_id; client users read their
-- own firm's invoices through client_access rows.
-- ---------------------------------------------------------------------------

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY invoices_read_own_client ON invoices
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM client_access c
      WHERE c.firm_id = invoices.firm_id
        AND c.client_id = invoices.client_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY invoices_tenant_isolation ON invoices
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE invoice_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_line_items FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_line_items_read_own_client ON invoice_line_items
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM invoices i
      JOIN client_access c ON c.firm_id = i.firm_id AND c.client_id = i.client_id
      WHERE i.firm_id = invoice_line_items.firm_id
        AND i.id = invoice_line_items.invoice_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY invoice_line_items_tenant_isolation ON invoice_line_items
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE invoice_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_status_events FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_status_events_read_own_client ON invoice_status_events
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM invoices i
      JOIN client_access c ON c.firm_id = i.firm_id AND c.client_id = i.client_id
      WHERE i.firm_id = invoice_status_events.firm_id
        AND i.id = invoice_status_events.invoice_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY invoice_status_events_tenant_isolation ON invoice_status_events
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE payment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_attempts_read_own_client ON payment_attempts
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM invoices i
      JOIN client_access c ON c.firm_id = i.firm_id AND c.client_id = i.client_id
      WHERE i.firm_id = payment_attempts.firm_id
        AND i.id = payment_attempts.invoice_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY payment_attempts_tenant_isolation ON payment_attempts
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);
