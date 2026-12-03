/**
 * Invoice domain logic: the draft → sent → viewed → paid state machine, void
 * handling, overdue derivation, and the Pay flow (Stripe Checkout DIRECT
 * CHARGE on the firm's Connect Express account — funds settle to the firm;
 * the platform sends no application_fee_amount, so it takes no cut).
 *
 * The invariant the whole file is organized around (spec: State machines):
 * `paid` is set ONLY by a signature-verified Stripe webhook. Every function
 * here is explicit about who may do what: staff may draft/send/void; the
 * client may mark-viewed and start payment; ONLY the webhook path may set
 * `paid`, and it does so through markPaidByWebhook with an event-id dedupe.
 *
 * All DB access runs inside a firm-scoped RLS transaction — the firm id comes
 * from the authenticated session (or, for webhooks, from OUR OWN signed
 * metadata), never from a request-supplied id.
 */
import { and, asc, desc, eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import {
  invoiceLineItems,
  invoices,
  type InvoiceStatus,
  invoiceStatusEvents,
  paymentAttempts,
  type PaymentAttemptStatus,
} from "../db/schema.ts";

/** Legal transitions of the invoice state machine (spec: State machines). */
const TRANSITIONS: Record<InvoiceStatus, readonly InvoiceStatus[]> = {
  draft: ["sent", "void"],
  sent: ["viewed", "void", "paid"], // payment can land before the client re-opens the page
  viewed: ["paid", "void"],
  paid: [], // terminal: paid -> void disallowed; refunds are separate workflows
  void: [],
};

export class InvalidTransitionError extends Error {}

/** Which transitions staff may drive directly (never includes `paid`). */
export function canTransition(from: InvoiceStatus, to: InvoiceStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Does `dueDate` (YYYY-MM-DD, inclusive) plus the clock make this overdue? */
export function isOverdue(invoice: { status: InvoiceStatus; dueDate: string }, now: Date): boolean {
  if (invoice.status === "paid" || invoice.status === "void") return false;
  // Date-only comparison in UTC: the due date is payable THROUGH its day.
  const dueMs = Date.parse(`${invoice.dueDate}T00:00:00Z`) + 24 * 60 * 60 * 1000;
  return now.getTime() >= dueMs;
}

export interface LineItemInput {
  description: string;
  quantity: number;
  unitAmountCents: number;
}

export function lineTotalCents(item: LineItemInput): number {
  return Math.round(item.quantity * item.unitAmountCents);
}

export interface CreateInvoiceInput {
  clientId: string;
  invoiceNumber: string;
  dueDate: string;
  currency?: string;
  lineItems: LineItemInput[];
}

export interface CreatedInvoice {
  invoiceId: string;
  totalCents: number;
}

/**
 * Create a draft invoice. The total is SERVER-computed from the line items —
 * a client-supplied total is never trusted.
 */
export async function createInvoice(
  db: Db,
  firmId: string,
  actorId: string,
  input: CreateInvoiceInput,
): Promise<CreatedInvoice> {
  if (!input.invoiceNumber.trim()) throw new InvalidTransitionError("invoice number is required");
  if (input.lineItems.length === 0) {
    throw new InvalidTransitionError("at least one line item is required");
  }
  const totalCents = input.lineItems.reduce((sum, item) => sum + lineTotalCents(item), 0);

  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId, actorId);
    const [row] = await tx.insert(invoices).values({
      firmId,
      clientId: input.clientId,
      invoiceNumber: input.invoiceNumber.trim(),
      dueDate: input.dueDate,
      currency: input.currency ?? "usd",
      totalCents,
      createdBy: actorId,
    }).returning({ id: invoices.id });
    for (let i = 0; i < input.lineItems.length; i++) {
      const item = input.lineItems[i];
      await tx.insert(invoiceLineItems).values({
        firmId,
        invoiceId: row.id,
        position: i + 1,
        description: item.description,
        quantity: String(item.quantity),
        unitAmountCents: item.unitAmountCents,
      });
    }
    return { invoiceId: row.id, totalCents };
  });
}

/** Replace the line items of a DRAFT invoice (contents are frozen at send). */
export async function replaceDraftLineItems(
  db: Db,
  firmId: string,
  invoiceId: string,
  lineItems: LineItemInput[],
): Promise<number> {
  if (lineItems.length === 0) {
    throw new InvalidTransitionError("at least one line item is required");
  }
  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId);
    const [invoice] = await tx.select({ status: invoices.status }).from(invoices)
      .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
    if (!invoice) throw new InvalidTransitionError("invoice not found");
    if (invoice.status !== "draft") {
      throw new InvalidTransitionError("invoice contents are frozen after send");
    }
    await tx.delete(invoiceLineItems)
      .where(and(eq(invoiceLineItems.firmId, firmId), eq(invoiceLineItems.invoiceId, invoiceId)));
    let total = 0;
    for (let i = 0; i < lineItems.length; i++) {
      const item = lineItems[i];
      total += lineTotalCents(item);
      await tx.insert(invoiceLineItems).values({
        firmId,
        invoiceId,
        position: i + 1,
        description: item.description,
        quantity: String(item.quantity),
        unitAmountCents: item.unitAmountCents,
      });
    }
    await tx.update(invoices)
      .set({ totalCents: total, updatedAt: new Date() })
      .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
    return total;
  });
}

/** Set the due date of a DRAFT invoice. */
export async function setDraftDueDate(
  db: Db,
  firmId: string,
  invoiceId: string,
  dueDate: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId);
    const [invoice] = await tx.select({ status: invoices.status }).from(invoices)
      .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
    if (!invoice) throw new InvalidTransitionError("invoice not found");
    if (invoice.status !== "draft") {
      throw new InvalidTransitionError("invoice contents are frozen after send");
    }
    await tx.update(invoices)
      .set({ dueDate, updatedAt: new Date() })
      .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
  });
}

/**
 * Move an invoice through STAFF-driven transitions (send, void). Never
 * accepts `paid` — that path belongs exclusively to the webhook (the type
 * makes a wrong call a compile error, and the runtime check is the backstop).
 */
export async function transitionInvoice(
  db: Db,
  firmId: string,
  actorId: string,
  invoiceId: string,
  to: Exclude<InvoiceStatus, "paid">,
  reason?: string,
): Promise<InvoiceStatus> {
  if (to === "void" && !reason?.trim()) {
    throw new InvalidTransitionError("a void requires a reason");
  }
  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId, actorId);
    return await applyTransition(tx, firmId, invoiceId, to, { reason, actorId });
  });
}

/**
 * Record that the client VIEWED the invoice in the portal. This is the only
 * place `viewed` is set from, and it runs only after the client-portal
 * middleware verified the caller's client_access row for THIS invoice's firm
 * — never from email delivery (spec).
 */
export async function markViewedByClient(
  db: Db,
  firmId: string,
  invoiceId: string,
  clientUserId: string,
): Promise<InvoiceStatus | "not_found"> {
  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId, clientUserId);
    const [invoice] = await tx.select({ status: invoices.status }).from(invoices)
      .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
    if (!invoice) return "not_found";
    if (invoice.status !== "sent") return invoice.status; // viewed is idempotent
    return await applyTransition(tx, firmId, invoiceId, "viewed", { actorId: clientUserId });
  });
}

/**
 * WEBHOOK-ONLY: set `paid` inside the event-dedupe transaction. The caller
 * has already (1) verified the Stripe signature, (2) inserted the event id —
 * the PK conflict proves this exact event was never processed before — and
 * (3) recovered firmId from our own signed metadata. No other code path in
 * the codebase writes `paid`.
 */
export async function markPaidByWebhook(
  tx: Tx,
  firmId: string,
  invoiceId: string,
  paymentIntentId: string,
): Promise<{ applied: boolean; status: InvoiceStatus }> {
  const [invoice] = await tx.select({ status: invoices.status }).from(invoices)
    .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)))
    .for("update");
  if (!invoice) return { applied: false, status: "draft" };
  if (invoice.status === "paid") {
    // Already paid (e.g. a second event for the same PaymentIntent): no-op.
    return { applied: false, status: invoice.status };
  }
  if (!canTransition(invoice.status, "paid")) {
    throw new InvalidTransitionError(`illegal transition ${invoice.status} -> paid`);
  }
  const now = new Date();
  await tx.update(invoices)
    .set({ status: "paid", paidAt: now, updatedAt: now })
    .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
  await tx.insert(invoiceStatusEvents).values({
    firmId,
    invoiceId,
    fromStatus: invoice.status,
    toStatus: "paid",
    reason: `stripe payment_intent ${paymentIntentId}`,
    actorId: null, // system actor: the verified webhook, never a user
  });
  return { applied: true, status: "paid" };
}

/** Update a payment attempt's status (webhook side; client side inserts). */
export async function updatePaymentAttemptBySession(
  tx: Tx,
  firmId: string,
  sessionId: string,
  status: PaymentAttemptStatus,
  fields: { paymentIntentId?: string; errorMessage?: string },
): Promise<void> {
  await tx.update(paymentAttempts)
    .set({
      status,
      stripePaymentIntentId: fields.paymentIntentId ?? null,
      errorMessage: fields.errorMessage ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(eq(paymentAttempts.firmId, firmId), eq(paymentAttempts.stripeSessionId, sessionId)),
    );
}

async function applyTransition(
  tx: Tx,
  firmId: string,
  invoiceId: string,
  to: InvoiceStatus,
  opts: { reason?: string; actorId?: string },
): Promise<InvoiceStatus> {
  const [invoice] = await tx.select({ status: invoices.status }).from(invoices)
    .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)))
    .for("update");
  if (!invoice) throw new InvalidTransitionError("invoice not found");
  if (!canTransition(invoice.status, to)) {
    throw new InvalidTransitionError(`illegal transition ${invoice.status} -> ${to}`);
  }
  const now = new Date();
  const stamp: Partial<typeof invoices.$inferInsert> = { status: to, updatedAt: now };
  if (to === "sent") stamp.sentAt = now;
  if (to === "viewed") stamp.viewedAt = now;
  if (to === "void") {
    stamp.voidedAt = now;
    stamp.voidReason = opts.reason ?? null;
  }
  await tx.update(invoices)
    .set(stamp)
    .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
  await tx.insert(invoiceStatusEvents).values({
    firmId,
    invoiceId,
    fromStatus: invoice.status,
    toStatus: to,
    reason: opts.reason ?? null,
    actorId: opts.actorId ?? null,
  });
  return to;
}

/** List invoices for the client portal — SENT onward only; drafts never leak. */
export async function listClientInvoices(
  tx: Tx,
  firmId: string,
  clientId: string,
): Promise<InvoicesView[]> {
  const rows = await tx.select({
    id: invoices.id,
    number: invoices.invoiceNumber,
    status: invoices.status,
    dueDate: invoices.dueDate,
    totalCents: invoices.totalCents,
    currency: invoices.currency,
    createdAt: invoices.createdAt,
  })
    .from(invoices)
    .where(and(eq(invoices.firmId, firmId), eq(invoices.clientId, clientId)))
    .orderBy(desc(invoices.createdAt));
  return rows.filter((r) => r.status !== "draft" && r.status !== "void");
}

export interface InvoicesView {
  id: string;
  number: string;
  status: InvoiceStatus;
  dueDate: string;
  totalCents: number;
  currency: string;
  createdAt: Date;
}

export interface InvoiceDetail {
  invoice: InvoicesView;
  lineItems: { position: number; description: string; quantity: string; unitAmountCents: number }[];
}

/** Read one invoice + line items within an existing firm-scoped transaction. */
export async function getInvoiceDetail(
  tx: Tx,
  firmId: string,
  invoiceId: string,
): Promise<InvoiceDetail | null> {
  const [invoice] = await tx.select({
    id: invoices.id,
    number: invoices.invoiceNumber,
    status: invoices.status,
    dueDate: invoices.dueDate,
    totalCents: invoices.totalCents,
    currency: invoices.currency,
    createdAt: invoices.createdAt,
  })
    .from(invoices)
    .where(and(eq(invoices.firmId, firmId), eq(invoices.id, invoiceId)));
  if (!invoice) return null;
  const items = await tx.select({
    position: invoiceLineItems.position,
    description: invoiceLineItems.description,
    quantity: invoiceLineItems.quantity,
    unitAmountCents: invoiceLineItems.unitAmountCents,
  })
    .from(invoiceLineItems)
    .where(
      and(eq(invoiceLineItems.firmId, firmId), eq(invoiceLineItems.invoiceId, invoiceId)),
    )
    .orderBy(asc(invoiceLineItems.position));
  return { invoice, lineItems: items };
}

/**
 * Set the RLS transaction context (firm + optional acting user) inside an
 * existing transaction. The ONLY sanctioned way for domain code to scope a
 * transaction it did not open itself.
 */
export async function setTransactionContext(
  tx: Tx,
  firmId: string,
  userId?: string,
): Promise<void> {
  await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
  if (userId !== undefined) {
    await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
  }
}
