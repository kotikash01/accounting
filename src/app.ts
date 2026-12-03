import { App } from "@fresh/core";
import { and, sql } from "drizzle-orm";
import { getSessionUser, listClientFirms, listStaffFirms } from "./auth/session.ts";
import { clients, documentRequests, documents, firmMemberships } from "./db/schema.ts";
import { createClientWithAccess, createFirmWithOwner } from "./lib/firms.ts";
import { createDocumentRequest } from "./lib/documents.ts";
import { authorizeDownload, InvalidTransitionError, transitionDocument } from "./lib/documents.ts";
import type { DocumentStatus } from "./db/schema.ts";
import {
  BillingFrozenError,
  createInvitation,
  InvalidInvitationError,
  redeemInvitation,
  revokeInvitation,
  SeatLimitError,
} from "./lib/invites.ts";
import { PlanChangeError, removeFirmMember } from "./lib/billing.ts";
import { resolveLanding } from "./lib/routing.ts";
import { registerClientPortalRoutes } from "./routes/clientPortal.ts";
import { registerInvoiceRoutes } from "./routes/invoices.ts";
import { registerClientInvoiceRoutes } from "./routes/clientInvoices.ts";
import { registerWebhookRoutes } from "./routes/webhooks.ts";
import { registerBillingRoutes } from "./routes/billing.ts";
import { syncSeatQuantityAfterCommit } from "./lib/billing.ts";
import {
  type AppDeps,
  authMiddleware,
  type PortalState,
  tenantMiddleware,
} from "./middleware/tenant.ts";
import { badRequest, conflict, html, notFound, page, redirect } from "./http/html.ts";
import { withFirmContext } from "./db/tenant.ts";
import { log, logError, newRequestId } from "./lib/logger.ts";
import { enforceDefaultLimit, type RateLimitScope } from "./lib/ratelimit.ts";
import { healthCheck, readinessCheck } from "./lib/health.ts";

export type PortalApp = App<PortalState>;

const NAV = html`<nav><a href="/">Home</a><a href="/switch">Switch context</a></nav>`;

export function createApp(deps: AppDeps): PortalApp {
  const app = new App<PortalState>();

  /**
   * 429 when the scope's limit is spent; null = proceed. Uses the
   * process-wide default store so a scope's budget is shared across ALL
   * routes in that scope (auth limits on /signup and /login draw from one
   * pool), not per-route pockets.
   */
  function enforceRateLimit(
    scope: RateLimitScope,
    req: Request,
    firmId?: string,
  ): Response | null {
    return enforceDefaultLimit(scope, req, firmId);
  }

  // Structured request logging + crash containment: OUTERMOST middleware
  // (registered first), so every request — including errors thrown by later
  // middleware — produces exactly one correlated log line and never a naked
  // 500 without a stack trace.
  app.use("/", async (ctx) => {
    const requestId = ctx.req.headers.get("x-request-id") ?? newRequestId();
    const started = Date.now();
    const fields = {
      request_id: requestId,
      method: ctx.req.method,
      path: new URL(ctx.req.url).pathname,
    };
    try {
      const res = await ctx.next();
      log("info", "request", {
        ...fields,
        status: res.status,
        duration_ms: Date.now() - started,
      });
      const headers = new Headers(res.headers);
      headers.set("x-request-id", requestId);
      return new Response(res.body, { status: res.status, headers });
    } catch (err) {
      logError("request_crash", err, fields);
      return new Response("Internal Server Error", {
        status: 500,
        headers: { "content-type": "text/plain", "x-request-id": requestId },
      });
    }
  });

  // Tenant middleware MUST be registered before any /f/:firmSlug/* route
  // (Fresh runs middleware in registration order).
  app.use("/f/:firmSlug", tenantMiddleware(deps));

  registerClientPortalRoutes(app, deps);
  registerInvoiceRoutes(app, deps);
  registerClientInvoiceRoutes(app, deps);
  registerWebhookRoutes(app, deps);
  registerBillingRoutes(app, deps);

  app.all("/api/auth/*", (ctx) => deps.auth.handler(ctx.req));

  // ------------------------------------------------------------------ health
  // Liveness never touches the DB; readiness proves the DB path end to end.
  app.get("/healthz", () => healthCheck());
  app.get("/healthz/ready", () => readinessCheck(deps.db));

  // ----------------------------------------------------------------- landing
  app.get("/", async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    if (!user) {
      return page(html`
        <h1>Accounting client portal</h1>
        <p>Isolated workspaces for accounting firms — documents and invoices for their clients.</p>
        <p><a href="/signup">Create a firm workspace</a> · <a href="/login">Sign in</a></p>
      `);
    }
    return landingRedirect(deps, user.id);
  });

  // ------------------------------------------------------------------ signup
  app.get("/signup", () =>
    page(html`
      <h1>Create your firm workspace</h1>
      <form method="post" action="/signup">
        <label>Firm name <input name="firmName" required></label>
        <label>Your name <input name="name" required></label>
        <label>Email <input name="email" type="email" required></label>
        <label>Password <input name="password" type="password" minlength="8" required></label>
        <label>Plan
                <select name="plan">
                  <option value="starter">Starter</option>
                  <option value="pro">Pro</option>
                  <option value="scale">Scale</option>
                </select>
              </label>
        <button type="submit">Create workspace</button>
      </form>
    `));

  app.post("/signup", async (ctx) => {
    // Auth scope: signup mints sessions from unauthenticated input.
    const limited = enforceRateLimit("auth", ctx.req);
    if (limited) return limited;
    const form = await ctx.req.formData();
    const firmName = String(form.get("firmName") ?? "").trim();
    const name = String(form.get("name") ?? "").trim();
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    const password = String(form.get("password") ?? "");
    const plan = String(form.get("plan") ?? "starter");
    if (!firmName || !email || password.length < 8) {
      return badRequest("Firm name, email and a password of at least 8 characters are required.");
    }

    let userId: string;
    let authHeaders: Headers;
    try {
      const result = await deps.auth.api.signUpEmail({
        body: { name, email, password },
        returnHeaders: true,
      });
      const response = result.response as { user?: { id: string } | null };
      if (!response.user) throw new Error("Sign-up failed.");
      userId = response.user.id;
      authHeaders = result.headers;
    } catch (err) {
      return badRequest(signupErrorMessage(err));
    }

    const firm = await createFirmWithOwner(deps.db, { name: firmName, ownerUserId: userId, plan });
    return redirect(`/f/${firm.slug}`, setCookies(authHeaders));
  });

  // ------------------------------------------------------------------- login
  app.get("/login", (ctx) => {
    const next = new URL(ctx.req.url).searchParams.get("next") ?? "";
    return page(html`
      <h1>Sign in</h1>
            ${next
              ? html`<form method="post" action="/login"><input type="hidden" name="next" value="${next}">
            <label>Email <input name="email" type="email" required></label>
            <label>Password <input name="password" type="password" required></label>
            <button type="submit">Sign in</button>
          </form>`
              : html`
                <form method="post" action="/login">
                  <label>Email <input name="email" type="email" required></label>
                  <label>Password <input name="password" type="password" required></label>
                  <button type="submit">Sign in</button>
                </form>
              `}
            <h2>Magic link (clients)</h2>
            <form method="post" action="/login/magic">
        <input type="hidden" name="next" value="${next}">
        <label>Email <input name="email" type="email" required></label>
        <button type="submit">Email me a sign-in link</button>
      </form>
    `);
  });

  app.post("/login", async (ctx) => {
    // Auth scope: password guesses are the classic brute-force target.
    const limited = enforceRateLimit("auth", ctx.req);
    if (limited) return limited;
    const form = await ctx.req.formData();
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    const password = String(form.get("password") ?? "");
    try {
      const result = await deps.auth.api.signInEmail({
        body: { email, password },
        returnHeaders: true,
      });
      const user = await getSessionUser(deps.auth, withCookies(ctx.req, result.headers));
      if (!user) return redirect("/", setCookies(result.headers));
      return await landingRedirect(deps, user.id, setCookies(result.headers));
    } catch {
      // One message for both unknown email and wrong password: no enumeration.
      return badRequest("Invalid email or password.");
    }
  });

  app.post("/login/magic", async (ctx) => {
    // Auth scope: each hit spends a magic-link email — classic mail-bomb target.
    const limited = enforceRateLimit("auth", ctx.req);
    if (limited) return limited;
    const form = await ctx.req.formData();
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    try {
      await deps.auth.api.signInMagicLink({
        body: { email, callbackURL: "/" },
        headers: ctx.req.headers,
        returnHeaders: true,
      });
    } catch {
      // Same response either way: no user enumeration via the magic-link form.
    }
    return redirect("/login?sent=1");
  });

  // --------------------------------------------------------- invite redemption
  app.get("/invite/:token", async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    const acceptUrl = `/invite/${ctx.params.token}`;
    if (!user) {
      return page(html`
        <h1>You have an invitation</h1>
        <p>Sign in with the email the invitation was sent to, then accept.</p>
        <p><a href="/login?next=${encodeURIComponent(acceptUrl)}">Sign in</a></p>
      `);
    }
    return page(html`
      <h1>You have an invitation</h1>
      <p>Accept it as <strong>${user.email}</strong>.</p>
      <form method="post" action="${acceptUrl}"><button type="submit">Accept invitation</button></form>
    `);
  });

  app.post("/invite/:token", async (ctx) => {
    const user = await getSessionUser(deps.auth, ctx.req);
    if (!user) return redirect(`/login?next=${encodeURIComponent(ctx.req.url)}`);
    // Auth scope: token redemption is single-use — scriptable hammering on a
    // token space must hit the limiter, not the invitations table.
    const limited = enforceRateLimit("auth", ctx.req, user.id);
    if (limited) return limited;
    try {
      const result = await redeemInvitation(deps.db, user.id, ctx.params.token);
      if (result.inviteeType === "internal") {
        return await landingRedirect(deps, user.id);
      }
      return redirect("/portal");
    } catch (err) {
      if (err instanceof SeatLimitError) return conflict(err.message);
      if (err instanceof InvalidInvitationError) {
        return page(
          html`
            <h1>Invitation not valid</h1>
            <p class="error">This invitation link is invalid, expired, or has already been used.</p>
          `,
          410,
        );
      }
      throw err;
    }
  });

  // ------------------------------------------------------- firm workspace /f/*

  app.get("/f/:firmSlug", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    return await withFirmContext(deps.db, firm.firmId, user.id, async (tx) => {
      const [clientCount] = await tx.select({ n: sql<number>`count(*)::int` })
        .from(clients);
      return page(html`
        <h1>${firm.name}</h1>
                <p class="muted">You are signed in as <strong>${firm.role}</strong>.</p>
                ${NAV}
                <ul>
          <li><a href="/f/${firm.slug}/team">Team &amp; invitations</a></li>
          <li><a href="/f/${firm.slug}/clients">Clients</a></li>
          <li><a href="/f/${firm.slug}/documents">Documents</a></li>
          <li><a href="/f/${firm.slug}/invoices">Invoices</a></li>
          <li><a href="/f/${firm.slug}/billing">Billing &amp; plan</a></li>
        </ul>
                <p>${clientCount.n} client(s) on record.</p>
      `);
    });
  });

  app.get("/f/:firmSlug/team", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    return await withFirmContext(deps.db, firm.firmId, user.id, async (tx) => {
      const members = await tx.select({
        userId: firmMemberships.userId,
        email: sql<string>`u.email`,
        role: firmMemberships.role,
        status: firmMemberships.status,
      }).from(firmMemberships).innerJoin(sql`"user" as u`, sql`u.id = ${firmMemberships.userId}`);
      const pending = await tx.select({
        id: sql<string>`i.id`,
        email: sql<string>`i.email`,
        role: sql<string>`i.role`,
        kind: sql<string>`i.invitee_type`,
      }).from(sql`invitations as i`).where(
        and(sql`i.used_at is null`, sql`i.revoked_at is null`, sql`i.expires_at > now()`),
      );
      return page(html`
        <h1>Team — ${firm.name}</h1>${NAV}
                <h2>Members</h2>
                <table><tr><th>Email</th><th>Role</th><th>Status</th><th></th></tr>
                  ${members.map((m) =>
                    html`
                      <tr>
                        <td>${m.email}</td>
                        <td>${m.role}</td>
                        <td>${m.status}</td>
                        <td>
                          ${m.status === "active" && m.role !== "owner"
                            ? html`
                              <form method="post" action="/f/${firm.slug}/team/remove"
                                style="display:inline">
                                <input type="hidden" name="userId" value="${m.userId}">
                                <button type="submit">Remove</button>
                              </form>
                            `
                            : ""}
                        </td>
                      </tr>
                    `
                  )}
                </table>
                <h2>Pending invitations</h2>
                ${pending.length === 0
                  ? html`<p class="muted">No pending invitations.</p>`
                  : html`<table><tr><th>Email</th><th>Role</th><th>Type</th><th></th></tr>
              ${
                    pending.map((i) =>
                      html`
                        <tr>
                          <td>${i.email}</td>
                          <td>${i.role}</td>
                          <td>${i.kind}</td>
                          <td>
                            <form method="post"
                              action="/f/${firm.slug}/team/invitations/${i.id}/revoke"
                              style="display:inline">
                              <button type="submit">Revoke</button>
                            </form>
                          </td>
                        </tr>
                      `
                    )
                  }
            </table>`}
                <h2>Invite an accountant</h2>
                <form method="post" action="/f/${firm.slug}/team/invite">
          <label>Email <input name="email" type="email" required></label>
          <label>Role
                    <select name="role">
                      <option value="accountant">Accountant</option>
                      <option value="admin">Admin</option>
                    </select>
                  </label>
          <button type="submit">Invite</button>
        </form>
      `);
    });
  });

  app.post("/f/:firmSlug/team/invite", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const email = String(form.get("email") ?? "").trim();
    const role = String(form.get("role") ?? "accountant");
    try {
      const { rawToken } = await createInvitation(deps.db, {
        firmId: firm.firmId,
        email,
        inviteeType: "internal",
        role,
        createdBy: user.id,
      });
      // The projection syncs AFTER the local transaction committed.
      await syncSeatQuantityAfterCommit(deps.db, deps.stripe?.client ?? null, firm.firmId);
      const origin = new URL(ctx.req.url).origin;
      // M1 dev delivery: the link is shown to the inviting admin. Email
      // delivery and per-firm rate limits are M5 hardening work.
      return page(html`
        <h1>Invitation created</h1>
        <p class="ok">Send this link to ${email}:</p>
        <p><code>${origin}/invite/${rawToken}</code></p>
        <p><a href="/f/${firm.slug}/team">Back to team</a></p>
      `);
    } catch (err) {
      if (err instanceof SeatLimitError) return conflict(err.message);
      if (err instanceof BillingFrozenError) return conflict(err.message);
      throw err;
    }
  });

  app.post("/f/:firmSlug/team/remove", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const userId = String(form.get("userId") ?? "").trim();
    try {
      await removeFirmMember(deps.db, deps.stripe?.client ?? null, {
        firmId: firm.firmId,
        userId,
        actorId: user.id,
      });
    } catch (err) {
      if (err instanceof PlanChangeError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/team`);
  });

  app.post("/f/:firmSlug/team/invitations/:invitationId/revoke", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    await revokeInvitation(deps.db, {
      firmId: firm.firmId,
      invitationId: ctx.params.invitationId,
      actorId: user.id,
    });
    return redirect(`/f/${firm.slug}/team`);
  });

  app.get("/f/:firmSlug/clients", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    return await withFirmContext(deps.db, firm.firmId, user.id, async (tx) => {
      const rows = await tx.select({ id: clients.id, name: clients.name, email: clients.email })
        .from(clients);
      return page(html`
        <h1>Clients — ${firm.name}</h1>${NAV}
                ${rows.length === 0
                  ? html`<p class="muted">No clients yet — add your first one below.</p>`
                  : html`<table><tr><th>Name</th><th>Email</th></tr>
              ${
                    rows.map((c) =>
                      html`
                        <tr>
                          <td>${c.name}</td>
                          <td>${c.email}</td>
                        </tr>
                      `
                    )
                  }
            </table>`}
                <h2>Add client &amp; send portal invite</h2>
                <form method="post" action="/f/${firm.slug}/clients">
          <label>Client name <input name="name" required></label>
          <label>Client email <input name="email" type="email" required></label>
          <button type="submit">Add &amp; invite</button>
        </form>
      `);
    });
  });

  app.post("/f/:firmSlug/clients", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const name = String(form.get("name") ?? "").trim();
    const email = String(form.get("email") ?? "").trim().toLowerCase();
    if (!name || !email) return badRequest("Client name and email are required.");

    const clientId = await createClientWithAccess(deps.db, firm.firmId, { name, email });
    try {
      const { rawToken } = await createInvitation(deps.db, {
        firmId: firm.firmId,
        email,
        inviteeType: "client",
        role: "client",
        clientId,
        createdBy: user.id,
      });
      const origin = new URL(ctx.req.url).origin;
      return page(html`
        <h1>Client added</h1>
        <p class="ok">Portal invite link for ${email}:</p>
        <p><code>${origin}/invite/${rawToken}</code></p>
        <p><a href="/f/${firm.slug}/clients">Back to clients</a></p>
      `);
    } catch (err) {
      if (err instanceof SeatLimitError) return conflict(err.message);
      throw err;
    }
  });

  // ------------------------------------------------------- firm document desk
  app.get("/f/:firmSlug/documents", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    return await withFirmContext(deps.db, firm.firmId, user.id, async (tx) => {
      const rows = await tx.select({
        id: documents.id,
        clientName: sql<string>`c.name`,
        docType: documents.docType,
        description: documents.description,
        status: documents.status,
        version: documents.currentVersion,
      })
        .from(documents)
        .innerJoin(
          sql`clients as c`,
          sql`c.firm_id = ${documents.firmId} and c.id = ${documents.clientId}`,
        )
        .orderBy(sql`documents.created_at desc`);
      const requests = await tx.select({
        id: documentRequests.id,
        clientName: sql<string>`c.name`,
        title: documentRequests.title,
        status: documentRequests.status,
      })
        .from(documentRequests)
        .innerJoin(
          sql`clients as c`,
          sql`c.firm_id = ${documentRequests.firmId} and c.id = ${documentRequests.clientId}`,
        )
        .orderBy(sql`document_requests.created_at desc`);
      const clientRows = await tx.select({ id: clients.id, name: clients.name }).from(clients);
      return page(html`
        <h1>Documents — ${firm.name}</h1>${NAV}
        <h2>Review queue</h2>
        ${rows.length === 0
          ? html`<p class="muted">No documents uploaded yet.</p>`
          : html`<table><tr><th>Client</th><th>Type</th><th>Description</th><th>Version</th><th>Status</th><th>Preview</th><th>Actions</th></tr>
            ${
            rows.map((d) =>
              html`
                <tr>
                  <td>${d.clientName}</td>
                  <td>${d.docType}</td>
                  <td>${d.description ?? ""}</td>
                  <td>v${d.version}</td>
                  <td>${d.status}</td>
                  <td><a href="/f/${firm.slug}/documents/${d.id}/preview">Preview</a></td>
                  <td class="actions">
                                  ${d.status === "uploaded"
                                    ? html`
                                      <form method="post" action="/f/${firm.slug}/documents/${d
                                        .id}/review" style="display:inline">
                                        <input type="hidden" name="action" value="pending_review">
                                        <button type="submit">Review</button>
                                      </form>
                                    `
                                    : ""}
                                  ${d.status === "pending_review"
                                    ? html`
                                      <form method="post" action="/f/${firm.slug}/documents/${d
                                        .id}/review" style="display:inline">
                                        <input type="hidden" name="action" value="approved">
                                        <button type="submit">Approve</button>
                                      </form>
                                      <form method="post" action="/f/${firm.slug}/documents/${d
                                        .id}/review" class="reject-form">
                                        <input type="hidden" name="action" value="rejected">
                                        <label>Reason <input name="reason" required></label>
                                        <button type="submit">Reject</button>
                                      </form>
                                    `
                                    : ""}
                                </td>
                </tr>
              `
            )
          }
          </table>`}
        <h2>Request a document from a client</h2>
        ${clientRows.length === 0
          ? html`<p class="muted">Add a client first — requests are addressed to a client.</p>`
          : html`
            <form method="post" action="/f/${firm.slug}/documents/requests">
              <label>Client
                            <select name="clientId">
                              ${clientRows.map((c) =>
                                html`<option value="${c.id}">${c.name}</option>`
                              )}
                            </select>
                          </label>
              <label>What do you need? <input name="title" required placeholder="2025 tax return"></label>
              <label>Notes <input name="description"></label>
              <button type="submit">Create request</button>
            </form>
          `}
        <h2>Document requests</h2>
        ${requests.length === 0
          ? html`<p class="muted">No document requests yet.</p>`
          : html`<table><tr><th>Client</th><th>Item</th><th>Status</th></tr>
            ${
            requests.map((r) =>
              html`
                <tr>
                  <td>${r.clientName}</td>
                  <td>${r.title}</td>
                  <td>${r.status}</td>
                </tr>
              `
            )
          }
          </table>`}
      `);
    });
  });

  app.post("/f/:firmSlug/documents/requests", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const clientId = String(form.get("clientId") ?? "").trim();
    const title = String(form.get("title") ?? "").trim();
    const description = String(form.get("description") ?? "").trim() || null;
    if (!clientId || !title) return badRequest("Client and a request title are required.");
    await createDocumentRequest(deps.db, firm.firmId, user.id, { clientId, title, description });
    return redirect(`/f/${firm.slug}/documents`);
  });

  app.post("/f/:firmSlug/documents/:documentId/review", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const action = String(form.get("action") ?? "");
    const reason = String(form.get("reason") ?? "").trim() || undefined;
    try {
      await transitionDocument(
        deps.db,
        firm.firmId,
        user.id,
        ctx.params.documentId,
        action as DocumentStatus,
        reason,
      );
    } catch (err) {
      if (err instanceof InvalidTransitionError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/documents`);
  });

  // Staff preview (M2 follow-up, fixed in M5): reviewing a client's upload
  // means SEEING it. Same authorization gate as the client download path —
  // authorizeDownload selects the version row under the firm's RLS context,
  // so a staff member of another firm gets a 404, never a URL — but the
  // presigned URL carries `inline` disposition so the browser renders the
  // PDF/image instead of saving it.
  app.get("/f/:firmSlug/documents/:documentId/preview", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const download = await authorizeDownload(
      deps.db,
      deps.storage,
      firm.firmId,
      user.id,
      ctx.params.documentId,
      null,
      "inline",
    );
    if (!download) return notFound();
    return new Response(null, { status: 302, headers: { location: download.url } });
  });

  // Staff download: identical gate, `attachment` disposition — the file
  // saves instead of rendering (kept distinct from preview on purpose:
  // "let me open it" and "let me keep it" are different audits).
  app.get("/f/:firmSlug/documents/:documentId/download", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const download = await authorizeDownload(
      deps.db,
      deps.storage,
      firm.firmId,
      user.id,
      ctx.params.documentId,
      null,
      "attachment",
    );
    if (!download) return notFound();
    return new Response(null, { status: 302, headers: { location: download.url } });
  });

  // ------------------------------------------------------------ client portal
  app.use("/portal", authMiddleware(deps));
  app.get("/portal", async (ctx) => {
    const user = ctx.state.user!;
    const firms = await listClientFirms(deps.db, user.id);
    return page(html`<h1>Your client portal</h1>${NAV}
      ${
      firms.length === 0
        ? html`
          <p
            class="muted">You don't have access to any firm yet. Accept an invitation link to get started.</p>
        `
        : html`<ul>${
          firms.map((f) =>
            html`<li><a href="/c/${f.slug}"><strong>${f.name}</strong> — documents</a></li>`
          )
        }</ul>`
    }`);
  });

  app.use("/switch", authMiddleware(deps));
  app.get("/switch", async (ctx) => {
    const user = ctx.state.user!;
    const staff = await listStaffFirms(deps.db, user.id);
    const client = await listClientFirms(deps.db, user.id);
    return page(html`<h1>Choose a context</h1>${NAV}
      <h2>Firm workspaces</h2>
      ${
      staff.length === 0
        ? html`<p class="muted">No firm memberships.</p>`
        : html`<ul>${
          staff.map((f) =>
            html`<li><a href="/f/${f.slug}">${f.name}</a> <span class="muted">(${f.role})</span></li>`
          )
        }</ul>`
    }
      <h2>Client portals</h2>
      ${
      client.length === 0
        ? html`<p class="muted">No client access.</p>`
        : html`<ul>${client.map((f) => html`<li>${f.name}</li>`)}</ul>`
    }`);
  });

  app.use("/", (ctx) => {
    if (ctx.req.url.includes("/invite/")) return ctx.next();
    return ctx.next();
  });

  app.notFound?.(() => notFound());
  return app;
}

/* ------------------------------------------------------------------ helpers */

async function landingRedirect(
  deps: AppDeps,
  userId: string,
  extraHeaders: HeadersInit = [],
): Promise<Response> {
  const staff = await listStaffFirms(deps.db, userId);
  const client = await listClientFirms(deps.db, userId);
  const landing = resolveLanding({
    firmSlugs: staff.map((s) => s.slug),
    clientSlugs: client.map((c) => c.slug),
  });
  switch (landing.kind) {
    case "firm":
      return redirect(`/f/${landing.slug}`, extraHeaders);
    case "client":
      return redirect("/portal", extraHeaders);
    case "switch":
      return redirect("/switch", extraHeaders);
    case "none":
      return redirect("/signup", extraHeaders);
  }
}

function setCookies(headers: Headers): [string, string][] {
  return headers.getSetCookie().map((c) => ["set-cookie", c] as [string, string]);
}

function withCookies(req: Request, headers: Headers): Request {
  const cookie = headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const existing = req.headers.get("cookie");
  const merged = existing ? `${existing}; ${cookie}` : cookie;
  const copy = new Request(req.url, { method: req.method, headers: req.headers });
  copy.headers.set("cookie", merged);
  return copy;
}

function signupErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.message.includes("already")) return "An account with this email already exists.";
    return err.message;
  }
  return "Sign-up failed.";
}
