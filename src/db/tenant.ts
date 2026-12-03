import { sql } from "drizzle-orm";
import type { Db, Tx } from "./client.ts";

/**
 * Run `fn` inside a transaction whose RLS context is the given user.
 *
 * app.user_id is set with set_config(..., true) — transaction-local, so it can
 * never survive on a pooled connection. This context is what lets a user read
 * their own membership/client-access rows ("which firms am I in?").
 */
export async function withUserContext<T>(
  db: Db,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    return fn(tx);
  });
}

/**
 * Run `fn` inside a transaction whose RLS context is the given firm (and,
 * optionally, the acting user). This is the ONLY sanctioned way to touch
 * tenant-owned rows: the firm id comes from the authenticated session via the
 * tenant middleware, never from a client-supplied id in the request.
 */
export async function withFirmContext<T>(
  db: Db,
  firmId: string,
  userId: string | null,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    if (userId !== null) {
      await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
    }
    return fn(tx);
  });
}

/**
 * Run `fn` in the special context of invite redemption: the only read key is
 * the SHA-256 hash of the presented token. The raw token never enters the
 * database or the transaction context.
 */
export async function withInviteContext<T>(
  db: Db,
  tokenHash: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.invite_token', ${tokenHash}, true)`);
    return fn(tx);
  });
}
