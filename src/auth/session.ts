import { and, eq } from "drizzle-orm";
import type { Auth } from "./auth.ts";
import type { Db, Tx } from "../db/client.ts";
import { withUserContext } from "../db/tenant.ts";
import { clientAccess, firmMemberships, type FirmRole, firms } from "../db/schema.ts";

export interface SessionUser {
  id: string;
  email: string;
  name: string;
}

/** Resolve the authenticated user from the request's session cookie. */
export async function getSessionUser(auth: Auth, req: Request): Promise<SessionUser | null> {
  const result = await auth.api.getSession({ headers: req.headers });
  if (!result?.user) return null;
  return { id: result.user.id, email: result.user.email, name: result.user.name };
}

export interface FirmScope {
  firmId: string;
  slug: string;
  name: string;
  role: FirmRole | "client";
}

/**
 * All firms the user works for as staff. Reads go through withUserContext so
 * RLS's user-scoped membership policy applies — the "which firms am I in?"
 * lookup itself never needs (and must never trust) a firm id.
 */
export async function listStaffFirms(db: Db, userId: string): Promise<FirmScope[]> {
  return await withUserScopes(db, userId, (tx) =>
    tx
      .select({
        firmId: firms.id,
        slug: firms.slug,
        name: firms.name,
        role: firmMemberships.role,
      })
      .from(firmMemberships)
      .innerJoin(firms, eq(firms.id, firmMemberships.firmId))
      .where(and(eq(firmMemberships.userId, userId), eq(firmMemberships.status, "active"))));
}

/** All firms the user is a client of. */
export async function listClientFirms(db: Db, userId: string): Promise<FirmScope[]> {
  return await withUserScopes(db, userId, (tx) =>
    tx
      .select({
        firmId: firms.id,
        slug: firms.slug,
        name: firms.name,
      })
      .from(clientAccess)
      .innerJoin(firms, eq(firms.id, clientAccess.firmId))
      .where(eq(clientAccess.userId, userId))
      // dedupe multiple client records per firm
      .groupBy(firms.id, firms.slug, firms.name))
    .then((rows) => rows.map((r) => ({ ...r, role: "client" as const })));
}

/**
 * Resolve a firm scope from the user's OWN memberships by slug. Returns null
 * when the user has no active membership — the tenant middleware turns that
 * into a 404 so the URL parameter never becomes an authorization decision.
 */
export async function resolveStaffFirm(
  db: Db,
  userId: string,
  slug: string,
): Promise<FirmScope | null> {
  const scopes = await listStaffFirms(db, userId);
  return scopes.find((s) => s.slug === slug) ?? null;
}

function withUserScopes<T>(
  db: Db,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  // Delegating to the shared tenant helper keeps the user-context GUC logic in
  // one place (session.ts is domain, tenant.ts is generic).
  return withUserContext(db, userId, fn);
}
