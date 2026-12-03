/**
 * Acceptance criterion 3 (M1): the migration check rejects any tenant table
 * without firm_id or an RLS policy — proven by both a passing audit on the
 * real migrations and by deliberately broken tables being flagged.
 */
import { assert, assertEquals } from "@std/assert";
import postgres from "postgres";
import { auditTenantSchema, NON_TENANT_TABLES, TENANT_TABLES } from "../src/db/audit.ts";
import { getHarness } from "./harness.ts";

const h = await getHarness();

Deno.test("criterion 3: applied migrations satisfy the tenant schema audit", async () => {
  const violations = await auditTenantSchema(h.db);
  assertEquals(violations, []);
});

Deno.test("criterion 3: registered tenant tables all exist", async () => {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    for (const table of TENANT_TABLES) {
      const exists = await admin.unsafe(
        "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1",
        [table],
      );
      assert(exists.length === 1, `expected tenant table ${table} to exist`);
    }
    for (const table of NON_TENANT_TABLES) {
      if (table === "schema_migrations") continue;
      const exists = await admin.unsafe(
        "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=$1",
        [table],
      );
      assert(exists.length === 1, `expected auth table ${table} to exist`);
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
});

Deno.test("criterion 3: an unpoliced firm_id table is rejected", async () => {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    await admin.unsafe(
      "CREATE TABLE audit_rogue_missing_policy (firm_id uuid not null, payload text)",
    );
    const violations = await auditTenantSchema(h.db);
    assert(
      violations.some((v) =>
        v.table === "audit_rogue_missing_policy" &&
        v.problem.includes("not registered as a protected tenant table")
      ),
      `expected rogue table to be flagged, got ${JSON.stringify(violations)}`,
    );
  } finally {
    await admin.unsafe("DROP TABLE IF EXISTS audit_rogue_missing_policy");
    await admin.end({ timeout: 5 });
  }
});

Deno.test("criterion 3: a registered tenant table losing its policy or FORCE RLS is rejected", async () => {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    // Registered-tenant-shaped failure: the tenant policy is dropped.
    await admin.unsafe("DROP POLICY clients_tenant_isolation ON clients");
    let violations = await auditTenantSchema(h.db);
    assert(
      violations.some((v) => v.table === "clients" && v.problem.includes("no RLS policy")),
      `expected clients to be flagged for a missing policy, got ${JSON.stringify(violations)}`,
    );

    // RLS without FORCE: the (non-superuser) owner could still bypass.
    await admin.unsafe("ALTER TABLE clients NO FORCE ROW LEVEL SECURITY");
    await admin.unsafe(
      "CREATE POLICY clients_tenant_isolation ON clients USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)",
    );
    violations = await auditTenantSchema(h.db);
    assert(
      violations.some((v) => v.table === "clients" && v.problem.includes("not forced")),
      `expected clients to be flagged for non-forced RLS, got ${JSON.stringify(violations)}`,
    );
  } finally {
    // Restore the exact migration state and prove the audit is green again.
    await admin.unsafe("DROP POLICY IF EXISTS clients_tenant_isolation ON clients");
    await admin.unsafe("ALTER TABLE clients FORCE ROW LEVEL SECURITY");
    await admin.unsafe(
      "CREATE POLICY clients_tenant_isolation ON clients USING (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid) WITH CHECK (firm_id = NULLIF(current_setting('app.firm_id', true), '')::uuid)",
    );
    const clean = await auditTenantSchema(h.db);
    assertEquals(clean, []);
    await admin.end({ timeout: 5 });
  }
});
