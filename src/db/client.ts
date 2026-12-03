import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export const Db = Symbol("Db");

/**
 * Application database handle.
 *
 * The connection must authenticate as a NON-superuser role (see README):
 * superusers bypass row level security entirely, which would turn the RLS
 * defense-in-depth layer off.
 */
// No explicit return annotation: `Db` below is `ReturnType<typeof createDb>`,
// so annotating here would be circular.
export function createDb(url: string) {
  const sql = postgres(url, {
    // Pooler-safe (Neon pooler / transaction pooling): server-side prepared
    // statements do not survive connection reuse across transactions.
    prepare: false,
    max: 10,
  });
  return drizzle(sql, { schema });
}

export type Db = ReturnType<typeof createDb>;

/** Transaction handle — same query surface as Db, scoped to one transaction. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function sqlClient(db: Db): postgres.Sql {
  return db.$client as postgres.Sql;
}

export async function closeDb(db: Db): Promise<void> {
  await (db.$client as postgres.Sql).end({ timeout: 5 });
}
