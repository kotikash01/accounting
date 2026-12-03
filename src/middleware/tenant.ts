import type { MiddlewareFn } from "@fresh/core";
import {
  type FirmScope,
  getSessionUser,
  resolveStaffFirm,
  type SessionUser,
} from "../auth/session.ts";
import type { Auth } from "../auth/auth.ts";
import type { Db } from "../db/client.ts";
import type { ClientPortalScope } from "../routes/clientPortal.ts";
import type { StripeClient } from "../lib/payments.ts";
import type { Storage } from "../storage/storage.ts";
import { notFound, redirect } from "../http/html.ts";

export interface PortalState {
  user: SessionUser | null;
  firm: FirmScope | null;
  /** Set by the client-portal middleware on /c/* routes. */
  clientScope: ClientPortalScope | null;
}

export interface AppDeps {
  db: Db;
  auth: Auth;
  storage: Storage;
  /**
   * Stripe (M3): the client for direct-charge checkout sessions plus the
   * webhook signing secret. Null = payments disabled (UI says so; the
   * webhook route answers 501).
   */
  stripe: { client: StripeClient; webhookSecret: string } | null;
}

/**
 * Tenant middleware for /f/:firmSlug routes.
 *
 * Firm identity is resolved from the AUTHENTICATED SESSION: the slug in the
 * URL is only ever matched against the firm scopes the signed-in user actually
 * holds. No membership -> 404, so the URL never becomes an authorization
 * decision and never leaks whether a firm exists.
 */
export function tenantMiddleware(deps: AppDeps): MiddlewareFn<PortalState> {
  return async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    if (!user) {
      return redirect(`/login?next=${encodeURIComponent(new URL(ctx.req.url).pathname)}`);
    }
    const firm = await resolveStaffFirm(deps.db, user.id, ctx.params.firmSlug);
    if (!firm) return notFound();
    ctx.state.user = user;
    ctx.state.firm = firm;
    return ctx.next();
  };
}

/** Require a session for client-facing routes (portal, invite acceptance). */
export function authMiddleware(deps: AppDeps): MiddlewareFn<PortalState> {
  return async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    if (!user) {
      return redirect(`/login?next=${encodeURIComponent(new URL(ctx.req.url).pathname)}`);
    }
    ctx.state.user = user;
    return ctx.next();
  };
}
