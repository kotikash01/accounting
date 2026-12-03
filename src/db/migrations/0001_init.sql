-- 0001_init.sql — M1: tenancy & auth schema
--
-- Conventions:
--  * Every tenant-owned table carries firm_id and a composite PRIMARY KEY (firm_id, id).
--  * Cross-tenant references are impossible: child tables use composite foreign keys
--    (firm_id, parent_id) -> parent (firm_id, id).
--  * RLS is the second net: FORCE ROW LEVEL SECURITY + a fail-closed policy keyed on
--    current_setting('app.firm_id'). Unset context evaluates to NULL -> zero rows,
--    never all rows. The application role must be a non-superuser (superusers and
--    table owners with BYPASSRLS bypass RLS entirely).

-- ---------------------------------------------------------------------------
-- Auth core (Better Auth models) — global, not tenant-owned
-- ---------------------------------------------------------------------------

CREATE TABLE "user" (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  image         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE "session" (
  id            TEXT PRIMARY KEY,
  expires_at    TIMESTAMPTZ NOT NULL,
  token         TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip_address    TEXT,
  user_agent    TEXT,
  user_id       TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE
);

CREATE TABLE "account" (
  id                        TEXT PRIMARY KEY,
  account_id                TEXT NOT NULL,
  provider_id               TEXT NOT NULL,
  user_id                   TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  access_token              TEXT,
  refresh_token             TEXT,
  id_token                  TEXT,
  access_token_expires_at   TIMESTAMPTZ,
  refresh_token_expires_at  TIMESTAMPTZ,
  scope                     TEXT,
  password                  TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE "verification" (
  id          TEXT PRIMARY KEY,
  identifier  TEXT NOT NULL,
  value       TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ
);

-- ---------------------------------------------------------------------------
-- Tenants
-- ---------------------------------------------------------------------------

CREATE TABLE firms (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   TEXT NOT NULL,
  slug                   TEXT NOT NULL,
  -- Local entitlement snapshot; Stripe is the billing system, not the authorizer (M4).
  seat_limit             INTEGER NOT NULL DEFAULT 3 CHECK (seat_limit >= 1),
  billing_status         TEXT NOT NULL DEFAULT 'active',
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX firms_slug_idx ON firms (slug);

CREATE TABLE firm_memberships (
  firm_id    UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'accountant')),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT firm_memberships_pk PRIMARY KEY (firm_id, id)
);
-- A user holds at most one active membership per firm.
CREATE UNIQUE INDEX firm_memberships_firm_user_active_idx
  ON firm_memberships (firm_id, user_id) WHERE status = 'active';
CREATE INDEX firm_memberships_user_idx ON firm_memberships (user_id);

CREATE TABLE clients (
  firm_id    UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL,
  email      TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT clients_pk PRIMARY KEY (firm_id, id)
);
CREATE UNIQUE INDEX clients_firm_email_idx ON clients (firm_id, email);

-- Client users are explicit access records, never inferred from an email on a
-- client record. A person may be an accountant in one firm and a client
-- contact in another, so authorization lives here, not on the user row.
CREATE TABLE client_access (
  firm_id    UUID NOT NULL,
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  client_id  UUID NOT NULL,
  user_id    TEXT NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT client_access_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT client_access_client_fk FOREIGN KEY (firm_id, client_id)
    REFERENCES clients (firm_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX client_access_unique_idx
  ON client_access (firm_id, client_id, user_id);
CREATE INDEX client_access_user_idx ON client_access (user_id);

-- Invitations are created before acceptance and carry a hashed, single-use,
-- expiring token. The raw token is never stored. Pending internal invitations
-- reserve a seat (see seat billing).
CREATE TABLE invitations (
  firm_id      UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id           UUID NOT NULL DEFAULT gen_random_uuid(),
  email        TEXT NOT NULL,
  invitee_type TEXT NOT NULL CHECK (invitee_type IN ('internal', 'client')),
  role         TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'accountant', 'client')),
  client_id    UUID,
  token_hash   TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_by   TEXT REFERENCES "user" (id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT invitations_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT invitations_client_fk FOREIGN KEY (firm_id, client_id)
    REFERENCES clients (firm_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX invitations_token_hash_idx ON invitations (token_hash);
CREATE INDEX invitations_firm_email_idx ON invitations (firm_id, email);

-- Append-only audit of seat-affecting changes (memberships and seat-reserving
-- invitations). Rows are never updated or deleted.
CREATE TABLE seat_events (
  firm_id    UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  change     INTEGER NOT NULL,
  from_count INTEGER NOT NULL,
  to_count   INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  actor_id   TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT seat_events_pk PRIMARY KEY (firm_id, id)
);

-- ---------------------------------------------------------------------------
-- Row Level Security — fail closed on all tenant-owned tables
--
-- Transaction context (SET LOCAL, never session-level):
--   app.firm_id       — the tenant the request operates on
--   app.user_id       — the authenticated user
--   app.invite_token  — SHA-256 of the invite token being redeemed (invite route only)
--
-- Unset context evaluates to NULL -> zero rows, never all rows. Users must be able
-- to see their OWN membership/access rows to resolve which firm they belong to
-- (the "which firm am I in?" lookup cannot itself require firm context), so
-- membership/access tables get a user-scoped read policy in addition to the
-- tenant-scoped policy. Everything else requires the tenant context.
-- ---------------------------------------------------------------------------

ALTER TABLE firms ENABLE ROW LEVEL SECURITY;
ALTER TABLE firms FORCE ROW LEVEL SECURITY;
CREATE POLICY firms_tenant_isolation ON firms
  USING (
    id = NULLIF(current_setting('app.firm_id', true), '')::uuid
    OR EXISTS (
      SELECT 1 FROM firm_memberships m
      WHERE m.firm_id = firms.id
        AND m.user_id = current_setting('app.user_id', true)
        AND m.status = 'active'
    )
    OR EXISTS (
      SELECT 1 FROM client_access c
      WHERE c.firm_id = firms.id
        AND c.user_id = current_setting('app.user_id', true)
    )
  )
  WITH CHECK (id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE firm_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE firm_memberships FORCE ROW LEVEL SECURITY;
-- A user can always see their own memberships (post-login routing, firm switcher).
CREATE POLICY firm_memberships_read_own ON firm_memberships
  FOR SELECT
  USING (user_id = current_setting('app.user_id', true));
-- All other access (and reads under tenant context) require the firm context.
CREATE POLICY firm_memberships_tenant_isolation ON firm_memberships
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE clients FORCE ROW LEVEL SECURITY;
CREATE POLICY clients_tenant_isolation ON clients
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE client_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE client_access FORCE ROW LEVEL SECURITY;
CREATE POLICY client_access_read_own ON client_access
  FOR SELECT
  USING (user_id = current_setting('app.user_id', true));
CREATE POLICY client_access_tenant_isolation ON client_access
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;
-- Redemption lookup: the hash of the presented token (never the raw token) acts
-- as the read key; without it, or without tenant context, zero rows. A second
-- FOR UPDATE policy is required because SELECT ... FOR UPDATE consults the
-- UPDATE policy too — without it the redemption row lock would be filtered out.
CREATE POLICY invitations_token_redemption ON invitations
  FOR SELECT
  USING (token_hash = current_setting('app.invite_token', true));
CREATE POLICY invitations_token_redemption_update ON invitations
  FOR UPDATE
  USING (token_hash = current_setting('app.invite_token', true))
  WITH CHECK (token_hash = current_setting('app.invite_token', true));
CREATE POLICY invitations_tenant_isolation ON invitations
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE seat_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE seat_events FORCE ROW LEVEL SECURITY;
CREATE POLICY seat_events_tenant_isolation ON seat_events
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);
