/**
 * Firm-side invoice desk: list, create (draft with line items), send, void.
 *
 * The state machine lives in lib/invoices.ts; these routes only parse input
 * and render. `paid` is deliberately ABSENT from every form action here —
 * no UI route can set it (spec acceptance criterion 2); only the verified
 * Stripe webhook moves an invoice to paid.
 */
import type { PortalApp } from "../app.ts";
import type { AppDeps } from "../middleware/tenant.ts";
import { clients, invoices } from "../db/schema.ts";
import { withFirmContext } from "../db/tenant.ts";
import { badRequest, html, page, redirect } from "../http/html.ts";
import { NAV } from "./nav.ts";
import {
  createInvoice,
  InvalidTransitionError,
  isOverdue,
  type LineItemInput,
  transitionInvoice,
} from "../lib/invoices.ts";
import { sql } from "drizzle-orm";

/** An invoice row for the desk list, with the derived overdue display state. */
function displayStatus(
  row: { status: string; dueDate: string },
  now: Date,
): string {
  if (
    (row.status === "sent" || row.status === "viewed") &&
    isOverdue({ status: row.status as "sent" | "viewed", dueDate: row.dueDate }, now)
  ) {
    return "overdue";
  }
  return row.status;
}

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() })
    .format(cents / 100);
}

/** Parse repeated form fields into line items (desc[i], qty[i], price[i]). */
export function readLineItems(form: FormData): LineItemInput[] {
  const descriptions = form.getAll("desc").map(String);
  const quantities = form.getAll("qty").map(String);
  const prices = form.getAll("price").map(String);
  const items: LineItemInput[] = [];
  for (let i = 0; i < descriptions.length; i++) {
    const description = descriptions[i].trim();
    if (!description) continue;
    const quantity = Number(quantities[i] ?? "1");
    const unitAmountCents = Math.round(Number(prices[i] ?? "0") * 100);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    if (!Number.isFinite(unitAmountCents) || unitAmountCents < 0) continue;
    items.push({ description, quantity, unitAmountCents });
  }
  return items;
}

/** Register the firm invoice desk routes on the Fresh app. */
export function registerInvoiceRoutes(app: PortalApp, deps: AppDeps): void {
  app.get("/f/:firmSlug/invoices", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    return await withFirmContext(deps.db, firm.firmId, user.id, async (tx) => {
      const rows = await tx.select({
        id: invoices.id,
        number: invoices.invoiceNumber,
        clientName: sql<string>`c.name`,
        status: invoices.status,
        dueDate: invoices.dueDate,
        totalCents: invoices.totalCents,
        currency: invoices.currency,
      })
        .from(invoices)
        .innerJoin(
          sql`clients as c`,
          sql`c.firm_id = ${invoices.firmId} and c.id = ${invoices.clientId}`,
        )
        .orderBy(sql`invoices.created_at desc`);
      const now = new Date();
      return page(html`
        <h1>Invoices — ${firm.name}</h1>${NAV}
        ${rows.length === 0
          ? html`<p class="muted">No invoices yet — create your first one below.</p>`
          : html`<table><tr><th>Number</th><th>Client</th><th>Amount</th><th>Due</th><th>Status</th><th>Actions</th></tr>
            ${
            rows.map((r) =>
              html`
                <tr>
                  <td>${r.number}</td>
                  <td>${r.clientName}</td>
                  <td>${money(r.totalCents, r.currency)}</td>
                  <td>${r.dueDate}</td>
                  <td>${displayStatus(r, now)}</td>
                  <td>
                    ${r.status === "draft"
                      ? html`
                        <form method="post" action="/f/${firm.slug}/invoices/${r
                          .id}/send" style="display:inline">
                          <button type="submit">Send</button>
                        </form>
                      `
                      : ""}
                    ${(r.status === "draft" || r.status === "sent" || r.status === "viewed")
                      ? html`
                        <form method="post" action="/f/${firm.slug}/invoices/${r
                          .id}/void" style="display:inline">
                          <label>Reason <input name="reason" required></label>
                          <button type="submit">Void</button>
                        </form>
                      `
                      : ""}
                  </td>
                </tr>
              `
            )
          }
          </table>`}
        <h2>Create invoice</h2>
        <form method="post" action="/f/${firm.slug}/invoices">
          <label>Client
            <select name="clientId">
              ${(await tx.select({ id: clients.id, name: clients.name }).from(clients)).map((c) =>
                html`<option value="${c.id}">${c.name}</option>`
              )}
            </select>
          </label>
          <label>Invoice number <input name="invoiceNumber" required placeholder="2026-001"></label>
          <label>Due date <input name="dueDate" type="date" required></label>
          <fieldset>
            <legend>Line items</legend>
            <label>Description <input name="desc" required placeholder="Bookkeeping — December"></label>
            <label>Quantity <input name="qty" type="number" step="0.01" min="0" value="1"></label>
            <label>Unit price <input name="price" type="number" step="0.01" min="0" required placeholder="150.00"></label>
            <label>Description <input name="desc" placeholder="(optional second line)"></label>
            <label>Quantity <input name="qty" type="number" step="0.01" min="0" value="1"></label>
            <label>Unit price <input name="price" type="number" step="0.01" min="0"></label>
          </fieldset>
          <button type="submit">Create draft</button>
        </form>
      `);
    });
  });

  app.post("/f/:firmSlug/invoices", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const clientId = String(form.get("clientId") ?? "").trim();
    const invoiceNumber = String(form.get("invoiceNumber") ?? "").trim();
    const dueDate = String(form.get("dueDate") ?? "").trim();
    const lineItems = readLineItems(form);
    if (!clientId || !invoiceNumber || !dueDate) {
      return badRequest("Client, invoice number and due date are required.");
    }
    try {
      await createInvoice(deps.db, firm.firmId, user.id, {
        clientId,
        invoiceNumber,
        dueDate,
        lineItems,
      });
    } catch (err) {
      if (err instanceof InvalidTransitionError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/invoices`);
  });

  app.post("/f/:firmSlug/invoices/:invoiceId/send", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    try {
      await transitionInvoice(deps.db, firm.firmId, user.id, ctx.params.invoiceId, "sent");
    } catch (err) {
      if (err instanceof InvalidTransitionError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/invoices`);
  });

  app.post("/f/:firmSlug/invoices/:invoiceId/void", async (ctx) => {
    const firm = ctx.state.firm!;
    const user = ctx.state.user!;
    const form = await ctx.req.formData();
    const reason = String(form.get("reason") ?? "").trim();
    try {
      await transitionInvoice(deps.db, firm.firmId, user.id, ctx.params.invoiceId, "void", reason);
    } catch (err) {
      if (err instanceof InvalidTransitionError) return badRequest(err.message);
      throw err;
    }
    return redirect(`/f/${firm.slug}/invoices`);
  });
}
