-- 0002_documents.sql — M2: document requests, uploads, versions, review states
--
-- Conventions (unchanged from 0001):
--  * Every tenant-owned table carries firm_id and a composite PRIMARY KEY (firm_id, id).
--  * Cross-tenant references are impossible: child tables use composite foreign keys
--    (firm_id, parent_id) -> parent (firm_id, id).
--  * RLS is the second net: FORCE ROW LEVEL SECURITY + a fail-closed policy keyed on
--    current_setting('app.firm_id'). Unset context evaluates to NULL -> zero rows.
--    Client users additionally read through their client_access rows (user-scoped
--    read policy), mirroring the firm_memberships/client_access pattern of 0001.

-- A firm asks a client for documents ("2025 tax return, bank statements").
-- The client sees these as a checklist; an upload that satisfies a request
-- flips it to received.
CREATE TABLE document_requests (
  firm_id    UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id         UUID NOT NULL DEFAULT gen_random_uuid(),
  client_id  UUID NOT NULL,
  title      TEXT NOT NULL,
  description TEXT,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'received')),
  created_by TEXT REFERENCES "user" (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT document_requests_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT document_requests_client_fk FOREIGN KEY (firm_id, client_id)
    REFERENCES clients (firm_id, id) ON DELETE CASCADE
);
CREATE INDEX document_requests_firm_client_idx ON document_requests (firm_id, client_id);

-- Document metadata. The state machine lives here:
--   uploaded -> pending_review -> approved / rejected
-- Resubmission after rejection creates a NEW row in document_versions —
-- the document row is the identity, versions are its immutable history.
CREATE TABLE documents (
  firm_id     UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  client_id   UUID NOT NULL,
  request_id  UUID,
  doc_type    TEXT NOT NULL,
  description TEXT,
  status      TEXT NOT NULL DEFAULT 'uploaded'
              CHECK (status IN ('uploaded', 'pending_review', 'approved', 'rejected')),
  current_version INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT REFERENCES "user" (id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT documents_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT documents_client_fk FOREIGN KEY (firm_id, client_id)
    REFERENCES clients (firm_id, id) ON DELETE CASCADE,
  CONSTRAINT documents_request_fk FOREIGN KEY (firm_id, request_id)
    REFERENCES document_requests (firm_id, id) ON DELETE SET NULL
);
CREATE INDEX documents_firm_client_idx ON documents (firm_id, client_id);
CREATE INDEX documents_firm_request_idx ON documents (firm_id, request_id);

-- Immutable uploaded bytes. A resubmission appends version 2, 3, ... —
-- existing version rows are never updated or deleted (originals preserved).
CREATE TABLE document_versions (
  firm_id     UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL,
  version     INTEGER NOT NULL,
  object_key  TEXT NOT NULL,
  filename    TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  size_bytes  BIGINT NOT NULL,
  uploaded_by TEXT REFERENCES "user" (id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT document_versions_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT document_versions_document_fk FOREIGN KEY (firm_id, document_id)
    REFERENCES documents (firm_id, id) ON DELETE CASCADE,
  CONSTRAINT document_versions_unique_version UNIQUE (firm_id, document_id, version)
);
CREATE INDEX document_versions_document_idx ON document_versions (firm_id, document_id);

-- Append-only audit of every document state transition (M5 criterion 1 will
-- assert no state change happens without an event row). Rows are never
-- updated or deleted; rejection reason travels on the event.
CREATE TABLE document_status_events (
  firm_id     UUID NOT NULL REFERENCES firms (id) ON DELETE CASCADE,
  id          UUID NOT NULL DEFAULT gen_random_uuid(),
  document_id UUID NOT NULL,
  from_status TEXT,
  to_status   TEXT NOT NULL,
  reason      TEXT,
  actor_id    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT document_status_events_pk PRIMARY KEY (firm_id, id),
  CONSTRAINT document_status_events_document_fk FOREIGN KEY (firm_id, document_id)
    REFERENCES documents (firm_id, id) ON DELETE CASCADE
);
CREATE INDEX document_status_events_document_idx ON document_status_events (firm_id, document_id);

-- ---------------------------------------------------------------------------
-- Row Level Security — fail closed on all tenant-owned tables
--
-- Tenant context: firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid.
-- Client users additionally get user-scoped reads through their client_access
-- rows, so the client portal can list its own documents without firm-staff
-- context (same shape as the firm_memberships_read_own policy in 0001).
-- ---------------------------------------------------------------------------

ALTER TABLE document_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY document_requests_read_own_client ON document_requests
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM client_access c
      WHERE c.firm_id = document_requests.firm_id
        AND c.client_id = document_requests.client_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY document_requests_tenant_isolation ON document_requests
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY documents_read_own_client ON documents
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM client_access c
      WHERE c.firm_id = documents.firm_id
        AND c.client_id = documents.client_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY documents_tenant_isolation ON documents
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE document_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY document_versions_read_own_client ON document_versions
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM documents d
      JOIN client_access c ON c.firm_id = d.firm_id AND c.client_id = d.client_id
      WHERE d.firm_id = document_versions.firm_id
        AND d.id = document_versions.document_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY document_versions_tenant_isolation ON document_versions
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);

ALTER TABLE document_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_status_events FORCE ROW LEVEL SECURITY;
CREATE POLICY document_status_events_read_own_client ON document_status_events
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM documents d
      JOIN client_access c ON c.firm_id = d.firm_id AND c.client_id = d.client_id
      WHERE d.firm_id = document_status_events.firm_id
        AND d.id = document_status_events.document_id
        AND c.user_id = current_setting('app.user_id', true)
    )
  );
CREATE POLICY document_status_events_tenant_isolation ON document_status_events
  USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)
  WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid);
