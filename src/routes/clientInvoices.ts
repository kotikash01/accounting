/**
 * Client-facing invoice views and the Pay flow.
 *
 * Draft and void invoices never render here (spec: drafts are not visible to
 * clients; void is a firm-side terminal state). Opening a sent invoice marks
 * it viewed — the ONLY place that happens, and only after the client-portal
 * middleware has verified the caller's client_access row for this firm.
 *
 * Pay creates a Stripe Checkout session as a DIRECT CHARGE on the firm's
 * Connect Express account (funds settle to the firm; the platform sends no
 * application_fee_amount) and records a payment_attempts row — the invoice
 * itself does NOT move here. It moves to paid only via the verified webhook.
 */
import { withUserContext } from "../db/tenant.ts";
import { paymentAttempts } from "../db/schema.ts";
import { html, notFound, page, redirect } from "../http/html.ts";
import {
  getInvoiceDetail,
  isOverdue,
  listClientInvoices,
  markViewedByClient,
  setTransactionContext,
} from "../lib/invoices.ts";
import { getFirmConnectAccount } from "../lib/payments.ts";
import { enforceDefaultLimit } from "../lib/ratelimit.ts";
import type { AppDeps } from "../middleware/tenant.ts";
import type { PortalApp } from "../app.ts";
import { clientPortalMiddleware } from "./clientPortal.ts";

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() })
    .format(cents / 100);
}

/** Register the client invoice routes on the Fresh app. */
export function registerClientInvoiceRoutes(app: PortalApp, deps: AppDeps): void {
  app.use("/c/:firmSlug/invoices", clientPortalMiddleware(deps));

  app.get("/c/:firmSlug/invoices", async (ctx) => {
    const scope = ctx.state.clientScope!;
    return await withUserContext(deps.db, ctx.state.user!.id, async (tx) => {
      await setTransactionContext(tx, scope.firmId, ctx.state.user!.id);
      const rows = await listClientInvoices(tx, scope.firmId, scope.clientId);
      const now = new Date();
      return page(html`
        <h1>Invoices — ${scope.firmName}</h1>
        <p><a href="/c/${ctx.params.firmSlug}">Documents</a> · <a href="/portal">My portal</a></p>
        ${rows.length === 0
          ? html`<p class="muted">No invoices yet.</p>`
          : html`<table><tr><th>Number</th><th>Amount</th><th>Due</th><th>Status</th><th></th></tr>
            ${
            rows.map((r) => {
              const overdue = isOverdue(r, now);
              return html`
                <tr>
                  <td>${r.number}</td>
                  <td>${money(r.totalCents, r.currency)}</td>
                  <td>${r.dueDate}${overdue
                    ? html`
                      <strong class="error">overdue</strong>
                    `
                    : ""}</td>
                  <td>${r.status}</td>
                  <td><a href="/c/${ctx.params.firmSlug}/invoices/${r.id}">View</a></td>
                </tr>
              `;
            })
          }
          </table>`}
      `);
    });
  });

  app.get("/c/:firmSlug/invoices/:invoiceId", async (ctx) => {
    const scope = ctx.state.clientScope!;
    const user = ctx.state.user!;
    const detail = await withUserContext(deps.db, user.id, async (tx) => {
      await setTransactionContext(tx, scope.firmId, user.id);
      return await getInvoiceDetail(tx, scope.firmId, ctx.params.invoiceId);
    });
    if (!detail) return notFound();

    // A verified client-access event sets `viewed` (spec) — never email
    // delivery, and never for a draft (which cannot even be read above).
    const status = await markViewedByClient(deps.db, scope.firmId, detail.invoice.id, user.id);
    if (status === "not_found") return notFound();

    const now = new Date();
    const overdue = isOverdue(detail.invoice, now);
    const payable = status === "sent" || status === "viewed";
    return page(html`
      <h1>Invoice ${detail.invoice.number}</h1>
      <p><a href="/c/${ctx.params.firmSlug}/invoices">All invoices</a></p>
      <p>Status: <strong>${overdue ? "overdue" : status}</strong> ·
        Due ${detail.invoice.dueDate} ·
        Total <strong>${money(detail.invoice.totalCents, detail.invoice.currency)}</strong></p>
      <table><tr><th>#</th><th>Description</th><th>Qty</th><th>Unit</th></tr>
        ${detail.lineItems.map((li) =>
          html`
            <tr>
              <td>${li.position}</td>
              <td>${li.description}</td>
              <td>${li.quantity}</td>
              <td>${money(li.unitAmountCents, detail.invoice.currency)}</td>
            </tr>
          `
        )}
      </table>
      ${payable
        ? html`
          <h2>Pay this invoice</h2>
          <form method="post" action="/c/${ctx.params.firmSlug}/invoices/${detail.invoice.id}/pay">
            <button type="submit">Pay ${money(
              detail.invoice.totalCents,
              detail.invoice.currency,
            )}</button>
          </form>
          <p class="muted">Payment is processed securely by Stripe on behalf of
            ${scope.firmName}. This portal never sees your card details.</p>
        `
        : status === "paid"
        ? html`<p class="ok">This invoice is paid — thank you.</p>`
        : ""}
    `);
  });

  app.post("/c/:firmSlug/invoices/:invoiceId/pay", async (ctx) => {
    // Payment scope: each hit mints a Stripe session — the most expensive
    // unauthenticated-adjacent action in the product. Firm-keyed, so one
    // client's abuse cannot starve another firm.
    const scope = ctx.state.clientScope!;
    const limited = enforceDefaultLimit("payment", ctx.req, scope.firmId);
    if (limited) return limited;
    const user = ctx.state.user!;
    if (!deps.stripe) {
      return page(
        html`
          <h1>Online payment unavailable</h1>
          <p class="error">Online payments are not configured yet. Please contact your firm.</p>
        `,
        503,
      );
    }
    const account = await getFirmConnectAccount(deps.db, scope.firmId);
    if (!account?.connectAccountId || !account.chargesEnabled) {
      return page(
        html`
          <h1>Online payment unavailable</h1>
          <p class="error">Your firm has not finished payment setup yet. Please contact them.</p>
        `,
        503,
      );
    }

    // The amount ALWAYS comes from the stored invoice, never the request.
    const detail = await withUserContext(deps.db, user.id, async (tx) => {
      await setTransactionContext(tx, scope.firmId, user.id);
      return await getInvoiceDetail(tx, scope.firmId, ctx.params.invoiceId);
    });
    if (!detail) return notFound();
    const { invoice } = detail;
    if (!(invoice.status === "sent" || invoice.status === "viewed")) {
      return page(
        html`
          <h1>Cannot pay this invoice</h1>
          <p class="error">This invoice is not payable (status: ${invoice.status}).</p>
        `,
        400,
      );
    }

    const origin = new URL(ctx.req.url).origin;
    const session = await deps.stripe.client.createInvoiceCheckoutSession({
      firmId: scope.firmId,
      firmConnectAccountId: account.connectAccountId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.number,
      description: `Invoice ${invoice.number}`,
      amountCents: invoice.totalCents,
      currency: invoice.currency,
      customerEmail: user.email,
      successUrl: `${origin}/c/${ctx.params.firmSlug}/invoices/${invoice.id}?paid=redirect`,
      cancelUrl: `${origin}/c/${ctx.params.firmSlug}/invoices/${invoice.id}`,
    });

    // Payment attempt recorded separately from invoice status (spec).
    await deps.db.transaction(async (tx) => {
      await setTransactionContext(tx, scope.firmId);
      await tx.insert(paymentAttempts).values({
        firmId: scope.firmId,
        invoiceId: invoice.id,
        stripeSessionId: session.sessionId,
        status: "initiated",
        amountCents: invoice.totalCents,
        currency: invoice.currency,
        initiatedBy: user.id,
      });
    });

    return redirect(session.url);
  });
}
