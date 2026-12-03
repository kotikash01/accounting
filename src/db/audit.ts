import { sql } from "drizzle-orm";
import type { Db } from "./client.ts";

/**
 * Structural tenancy invariants, enforced by CI (tests/migration-check.test.ts):
 * every tenant-owned table must carry firm_id, have RLS ENABLED and FORCED, and
 * have at least one policy. Any other table that carries a firm_id column is
 * by definition tenant-owned and must satisfy the same rules.
 */
export const TENANT_TABLES = [
  "firms",
  "firm_memberships",
  "clients",
  "client_access",
  "invitations",
  "seat_events",
  "document_requests",
  "documents",
  "document_versions",
  "document_status_events",
  "invoices",
  "invoice_line_items",
  "invoice_status_events",
  "payment_attempts",
] as const;

export const NON_TENANT_TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "stripe_events",
  "schema_migrations",
  "plan_prices",
] as const;

export interface TenantSchemaViolation {
  table: string;
  problem: string;
}

interface RlsRow {
  tablename: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
  policy_count: string;
}

export async function auditTenantSchema(db: Db): Promise<TenantSchemaViolation[]> {
  const result = (await db.execute(sql`
    SELECT c.relname AS tablename,
           c.relrowsecurity::bool AS relrowsecurity,
           c.relforcerowsecurity::bool AS relforcerowsecurity,
           (SELECT count(*) FROM pg_policies p
             WHERE p.schemaname = 'public' AND p.tablename = c.relname)::text AS policy_count
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
  `)) as unknown as { rows: RlsRow[] } | RlsRow[];
  // drizzle's postgres-js execute returns the row array directly.
  const rows: RlsRow[] = Array.isArray(result) ? result : result.rows ?? [];

  const byTable = new Map<string, RlsRow>();
  for (const row of rows) byTable.set(row.tablename, row);

  const violations: TenantSchemaViolation[] = [];

  // 1. Registered tenant tables must exist and be fully protected.
  for (const table of TENANT_TABLES) {
    const row = byTable.get(table);
    if (!row) {
      violations.push({ table, problem: "table missing" });
      continue;
    }
    if (!row.relrowsecurity) {
      violations.push({ table, problem: "RLS not enabled" });
    }
    if (!row.relforcerowsecurity) {
      violations.push({ table, problem: "RLS not forced (table owner can bypass)" });
    }
    if (row.policy_count === "0") {
      violations.push({ table, problem: "no RLS policy" });
    }
  }

  // 2. Any other table with a firm_id column is tenant-owned by definition.
  const firmIdResult = (await db.execute(sql`
    SELECT c.relname AS tablename
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN information_schema.columns col
      ON col.table_schema = n.nspname AND col.table_name = c.relname
      AND col.column_name = 'firm_id'
    WHERE n.nspname = 'public' AND c.relkind = 'r'
  `)) as unknown as { rows: { tablename: string }[] } | { tablename: string }[];
  // drizzle's postgres-js execute returns the row array directly.
  const firmIdTables: { tablename: string }[] = Array.isArray(firmIdResult)
    ? firmIdResult
    : firmIdResult.rows ?? [];

  const registered = new Set<string>([...TENANT_TABLES, ...NON_TENANT_TABLES]);
  for (const { tablename } of firmIdTables) {
    if (registered.has(tablename)) continue;
    const row = byTable.get(tablename);
    if (!row?.relrowsecurity || !row.relforcerowsecurity || row.policy_count === "0") {
      violations.push({
        table: tablename,
        problem: "has firm_id but is not registered as a protected tenant table",
      });
    }
  }

  return violations;
}
