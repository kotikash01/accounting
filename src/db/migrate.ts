import { readdir } from "node:fs/promises";
import { join } from "node:path";
import postgres from "postgres";
import { moduleDir } from "../lib/env.ts";

const MIGRATIONS_DIR = join(moduleDir(import.meta), "migrations");

export interface MigrationOptions {
  /** Connection that owns schema changes (superuser/owner in CI and dev). */
  databaseUrl: string;
  /**
   * When set, also ensure the non-superuser application role (`portal_app`)
   * exists and can read/write all tables. Required for tests/CI so RLS is
   * actually exercised; unset in production, where DATABASE_URL already is the
   * restricted role.
   */
  ensureAppRoleUrl?: string;
  appRolePassword?: string;
}

export const APP_ROLE = "portal_app";

/** Idempotently create the restricted application role and grant table access. */
export async function ensureAppRole(ownerUrl: string, password: string): Promise<void> {
  // Role creation is cluster-wide, but every caller connects to its own
  // database — and advisory locks are database-scoped, so locks taken on
  // different databases never serialize. Provision the role through one fixed
  // connection to the maintenance database ("postgres"), where a cluster-wide
  // advisory lock actually serializes parallel callers; run the per-database
  // grants on a connection to the caller's database.
  const maintenanceUrl = ownerUrl.replace(/\/[^/?]+(\?|$)/, "/postgres$1");
  const maintenance = postgres(maintenanceUrl, { max: 1 });
  const advisoryKey = 1844674407370955161n; // fixed key: app-role provisioning
  try {
    await maintenance.unsafe(`SELECT pg_advisory_lock(${advisoryKey})`);
    try {
      await maintenance.unsafe(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${password}';
        END IF;
      END $$;`);
    } finally {
      await maintenance.unsafe(`SELECT pg_advisory_unlock(${advisoryKey})`);
    }
  } finally {
    await maintenance.end({ timeout: 5 });
  }

  const admin = postgres(ownerUrl, { max: 1 });
  try {
    await admin.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE};`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

export async function runMigrations(opts: MigrationOptions): Promise<void> {
  const admin = postgres(opts.databaseUrl, { max: 1 });
  try {
    await admin.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const applied = await admin.unsafe(
        "SELECT 1 FROM schema_migrations WHERE name = $1",
        [file],
      );
      if (applied.length > 0) continue;
      const statements = await Deno.readTextFile(join(MIGRATIONS_DIR, file));
      // One transaction per migration: a half-applied migration must not exist.
      await admin.begin(async (tx) => {
        await tx.unsafe(statements);
        await tx.unsafe("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      });
    }
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/** Truncate every table — used only by the test harness between suites. */
export async function truncateAll(ownerUrl: string): Promise<void> {
  const admin = postgres(ownerUrl, { max: 1 });
  try {
    await admin.unsafe(`DO $$ DECLARE t TEXT;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public') THEN RETURN; END IF;
        FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public'
          AND tablename NOT IN ('schema_migrations')
        LOOP
          EXECUTE format('TRUNCATE TABLE %I CASCADE', t);
        END LOOP;
      END $$;`);
  } finally {
    await admin.end({ timeout: 5 });
  }
}

export async function applyMigrationsCli(): Promise<void> {
  const url = Deno.env.get("MIGRATION_DATABASE_URL") ?? Deno.env.get("DATABASE_URL");
  if (!url) {
    throw new Error("MIGRATION_DATABASE_URL or DATABASE_URL is required to run migrations");
  }
  await runMigrations({ databaseUrl: url });
  const appRoleUrl = Deno.env.get("APP_ROLE_DATABASE_URL");
  if (appRoleUrl) {
    await ensureAppRole(
      appRoleUrl,
      Deno.env.get("APP_ROLE_PASSWORD") ?? "portal_app_dev",
    );
  }
}

if (import.meta.main) {
  await applyMigrationsCli();
}
