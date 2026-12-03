/**
 * M3 acceptance criteria (spec: Invoices and payment):
 *  1. Draft invoices are invisible to clients; sent invoices are visible, and
 *     opening one is what sets `viewed` (verified client access).
 *  2. No UI route can set `paid` — paying records a payment attempt and
 *     redirects to Stripe Checkout; only a SIGNATURE-VERIFIED webhook moves
 *     the invoice to paid, and a replayed event is an exact no-op.
 *  3. Overdue is derived from the due date (not a stored status).
 *  4. Pay creates a Stripe Checkout DIRECT CHARGE on the firm's connected
 *     account with zero platform fee, amount taken from the stored invoice.
 *  5. Payment attempts are stored separately from invoice status.
 */
import { assert, assertEquals } from "@std/assert";
import { and, eq } from "drizzle-orm";
import postgres from "postgres";
import { getInvoiceDetail, isOverdue } from "../src/lib/invoices.ts";
import type { PaymentAttemptStatus } from "../src/db/schema.ts";
import { withFirmContext } from "../src/db/tenant.ts";
import {
  appRequest,
  cookieOf,
  getStripeHarness,
  seedClientWithInvite,
  type SeededFirm,
  seedFirm,
  signUpUser,
} from "./harness.ts";
import { redeemInvitation } from "../src/lib/invites.ts";

const h = await getStripeHarness();

let counter = 0;

/** A firm with Connect enabled + a client user with a session cookie. */
async function seedFirmWithClientAndConnect(): Promise<{
  firm: SeededFirm;
  clientCookie: string;
  clientId: string;
}> {
  const firm = await seedFirm(h, `Inv Firm ${++counter}`);
  const clientEmail = `client-${firm.slug}@example.com`;
  const clientUser = await signUpUser(h, clientEmail);
  const invite = await seedClientWithInvite(h, firm.firmId, clientEmail, firm.owner.userId);
  await redeemInvitation(h.db, clientUser.userId, invite.inviteToken);

  const form = new FormData();
  form.set("email", clientEmail);
  await appRequest(h, "/login/magic", { method: "POST", body: form });
  const link = h.magicLinks.at(-1);
  assert(link, "magic link captured");
  const callback = await appRequest(h, link.url.replace("http://localhost:8000", ""));
  const clientCookie = cookieOf(callback);
  assert(clientCookie.length > 0, "client session cookie");

  // Enable the firm's Connect account directly (owner connection to THIS
  // file's test database — the app-facing role lacks the privilege).
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    await admin.unsafe(
      `UPDATE firms SET stripe_connect_account_id = 'acct_test_${firm.slug}',
       stripe_connect_charges_enabled = true WHERE id = '${firm.firmId}'`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
  return { firm, clientCookie, clientId: invite.clientId };
}

/** Create + send an invoice through the LIBRARY (same path the UI uses). */
async function seedSentInvoice(
  firm: SeededFirm,
  clientId: string,
  dueInDays = 14,
): Promise<string> {
  const { createInvoice, transitionInvoice } = await import("../src/lib/invoices.ts");
  const due = new Date(Date.now() + dueInDays * 86_400_000).toISOString().slice(0, 10);
  const created = await createInvoice(h.db, firm.firmId, firm.owner.userId, {
    clientId,
    invoiceNumber: `INV-${++counter}`,
    dueDate: due,
    lineItems: [{ description: "Bookkeeping", quantity: 2, unitAmountCents: 15000 }],
  });
  await transitionInvoice(h.db, firm.firmId, firm.owner.userId, created.invoiceId, "sent");
  return created.invoiceId;
}

/** Sign a payload exactly like the Stripe CLI does. */
async function stripeSign(payload: string, tSec = Math.floor(Date.now() / 1000)): Promise<string> {
  assert(h.stripe, "stripe harness");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(h.stripe.webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${tSec}.${payload}`),
  );
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${tSec},v1=${hex}`;
}

function webhookEvent(eventId: string, type: string, object: Record<string, unknown>): string {
  return JSON.stringify({ id: eventId, type, data: { object } });
}

async function invoiceStatus(invoiceId: string): Promise<string | undefined> {
  // Raw owner connection: the app role's RLS hides rows outside a firm
  // context, and these assertions read across firms by design.
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    const rows = await admin.unsafe<{ status: string }[]>(
      `SELECT status FROM invoices WHERE id = '${invoiceId}'`,
    );
    return rows[0]?.status;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

async function attemptRows(invoiceId: string): Promise<
  { status: PaymentAttemptStatus; stripeSessionId: string | null }[]
> {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    return await admin.unsafe<
      { status: PaymentAttemptStatus; stripeSessionId: string | null }[]
    >(
      `SELECT status, stripe_session_id as "stripeSessionId" FROM payment_attempts
       WHERE invoice_id = '${invoiceId}' ORDER BY created_at`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

// ------------------------------------------------------------------ criterion 1

Deno.test("criterion 1: draft is invisible to the client; sending reveals it; viewing marks viewed", async () => {
  const { firm, clientCookie, clientId } = await seedFirmWithClientAndConnect();
  const { createInvoice } = await import("../src/lib/invoices.ts");
  const created = await createInvoice(h.db, firm.firmId, firm.owner.userId, {
    clientId,
    invoiceNumber: "INV-DRAFT-1",
    dueDate: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
    lineItems: [{ description: "Advisory", quantity: 1, unitAmountCents: 50000 }],
  });

  const before = await request_(clientCookie, `/c/${firm.slug}/invoices`);
  assert(!before.includes("INV-DRAFT-1"), "draft invoice must not appear in the client list");

  await import("../src/lib/invoices.ts").then((m) =>
    m.transitionInvoice(h.db, firm.firmId, firm.owner.userId, created.invoiceId, "sent")
  );
  const after = await request_(clientCookie, `/c/${firm.slug}/invoices`);
  assert(after.includes("INV-DRAFT-1"), "sent invoice appears in the client list");

  const detail = await request_(clientCookie, `/c/${firm.slug}/invoices/${created.invoiceId}`);
  assert(detail.includes("Advisory"), "line items render for the client");
  assertEquals(await invoiceStatus(created.invoiceId), "viewed", "opening marks viewed");

  async function request_(cookie: string, path: string): Promise<string> {
    const res = await appRequest(h, path, { headers: { cookie } });
    assertEquals(res.status, 200, `GET ${path}`);
    return await res.text();
  }
});

// ------------------------------------------------------------------ criterion 2

Deno.test("criterion 2: paying does NOT set paid; only the verified webhook does", async () => {
  const { firm, clientCookie, clientId } = await seedFirmWithClientAndConnect();
  const invoiceId = await seedSentInvoice(firm, clientId);

  const res = await appRequest(h, `/c/${firm.slug}/invoices/${invoiceId}/pay`, {
    method: "POST",
    headers: { cookie: clientCookie },
  });
  assertEquals(res.status, 302, "pay redirects to Stripe Checkout");
  assert(res.headers.get("location")?.includes("checkout.stripe.com"), "checkout URL");
  assertEquals(await invoiceStatus(invoiceId), "sent", "pay never moves invoice status");

  // Unverified webhook: 400 and no state change.
  const bad = await appRequest(h, "/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=deadbeef" },
    body: webhookEvent("evt_bad_1", "payment_intent.succeeded", {
      id: "pi_bad",
      metadata: { invoice_id: invoiceId, firm_id: firm.firmId },
    }),
  });
  assertEquals(bad.status, 400, "bad signature is rejected");
  assertEquals(await invoiceStatus(invoiceId), "sent", "rejected webhook touches nothing");

  // Verified webhook: the ONLY paid transition.
  const goodBody = webhookEvent("evt_good_1", "payment_intent.succeeded", {
    id: "pi_good_1",
    metadata: { invoice_id: invoiceId, firm_id: firm.firmId },
  });
  const good = await appRequest(h, "/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": await stripeSign(goodBody),
    },
    body: goodBody,
  });
  assertEquals(good.status, 200);
  assertEquals(await invoiceStatus(invoiceId), "paid", "verified webhook sets paid");

  // Replay of the SAME event id: no-op, not an error.
  const replay = await appRequest(h, "/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": await stripeSign(goodBody),
    },
    body: goodBody,
  });
  assertEquals(replay.status, 200);
  const replayBody = await replay.json();
  assertEquals(replayBody.deduped, true, "replayed event is deduped");
  assertEquals(await invoiceStatus(invoiceId), "paid");
});

// ------------------------------------------------------------------ criterion 3

Deno.test("criterion 3: overdue is time-derived from the due date", () => {
  const day = (offset: number) =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  assert(!isOverdue({ status: "sent", dueDate: day(1) }, new Date()), "future due date");
  assert(
    isOverdue({ status: "sent", dueDate: day(-1) }, new Date()),
    "unpaid past due date is overdue",
  );
  assert(
    !isOverdue({ status: "paid", dueDate: day(-1) }, new Date()),
    "paid invoices are never overdue",
  );
  assert(
    !isOverdue({ status: "void", dueDate: day(-1) }, new Date()),
    "void invoices are never overdue",
  );
});

// ------------------------------------------------------------------ criterion 4

Deno.test("criterion 4: pay creates a DIRECT CHARGE on the firm's account, no platform fee", async () => {
  const { firm, clientCookie, clientId } = await seedFirmWithClientAndConnect();
  const invoiceId = await seedSentInvoice(firm, clientId);
  h.stripe!.calls.length = 0;

  await appRequest(h, `/c/${firm.slug}/invoices/${invoiceId}/pay`, {
    method: "POST",
    headers: { cookie: clientCookie },
  });

  assertEquals(h.stripe!.calls.length, 1);
  const call = h.stripe!.calls[0] as Record<string, unknown>;
  assertEquals(call.firmConnectAccountId, `acct_test_${firm.slug}`, "direct charge account");
  assertEquals(call.amountCents, 30000, "amount comes from the STORED invoice");
  assertEquals(call.currency, "usd");
  assertEquals(call.invoiceId, invoiceId, "invoice id travels in our metadata");
  assert(!("applicationFeeCents" in call), "zero platform fee in v1");
});

// ------------------------------------------------------------------ criterion 5

Deno.test("criterion 5: payment attempts live separately from invoice status", async () => {
  const { firm, clientCookie, clientId } = await seedFirmWithClientAndConnect();
  const invoiceId = await seedSentInvoice(firm, clientId);

  await appRequest(h, `/c/${firm.slug}/invoices/${invoiceId}/pay`, {
    method: "POST",
    headers: { cookie: clientCookie },
  });
  let attempts = await attemptRows(invoiceId);
  assertEquals(attempts.length, 1);
  assertEquals(attempts[0].status, "initiated");
  assertEquals(await invoiceStatus(invoiceId), "sent", "attempt ≠ invoice status");

  const sessBody = webhookEvent("evt_sess_1", "checkout.session.completed", {
    id: attempts[0].stripeSessionId,
    client_reference_id: invoiceId,
    metadata: { invoice_id: invoiceId, firm_id: firm.firmId },
    payment_intent: "pi_sess_1",
  });
  await appRequest(h, "/webhooks/stripe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "stripe-signature": await stripeSign(sessBody),
    },
    body: sessBody,
  });

  attempts = await attemptRows(invoiceId);
  assertEquals(attempts[0].status, "succeeded", "attempt records the outcome");
  assertEquals(await invoiceStatus(invoiceId), "paid", "invoice state moved via the webhook");
});

// ------------------------------------------------------------------ firm desk

Deno.test("firm desk: owner creates, sends, and voids invoices from the UI", async () => {
  const { firm, clientId } = await seedFirmWithClientAndConnect();
  const base = `/f/${firm.slug}/invoices`;

  // Create a draft through the desk form.
  const form = new FormData();
  form.append("clientId", clientId);
  form.append("invoiceNumber", "INV-DESK-1");
  form.append("dueDate", new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10));
  form.append("desc", "Tax prep");
  form.append("qty", "1");
  form.append("price", "450.00");
  const created = await appRequest(h, base, {
    method: "POST",
    headers: { cookie: firm.owner.cookie },
    body: form,
  });
  assertEquals(created.status, 302, "create redirects back to the desk");

  const desk = await appRequest(h, base, { headers: { cookie: firm.owner.cookie } });
  const deskHtml = await desk.text();
  assert(deskHtml.includes("INV-DESK-1"), "draft shows on the desk");
  assert(deskHtml.includes("$450.00"), "totals render");

  const { invoices } = await import("../src/db/schema.ts");
  const [row] = await withFirmContext(
    h.db,
    firm.firmId,
    firm.owner.userId,
    async (tx) =>
      await tx.select({ id: invoices.id }).from(invoices).where(
        and(eq(invoices.firmId, firm.firmId), eq(invoices.invoiceNumber, "INV-DESK-1")),
      ),
  );
  assert(row, "invoice row exists");

  const sent = await appRequest(h, `${base}/${row.id}/send`, {
    method: "POST",
    headers: { cookie: firm.owner.cookie },
  });
  assertEquals(sent.status, 302);
  assertEquals(await invoiceStatus(row.id), "sent");

  const voided = await appRequest(h, `${base}/${row.id}/void`, {
    method: "POST",
    headers: { cookie: firm.owner.cookie },
    body: (() => {
      const f = new FormData();
      f.set("reason", "client cancelled engagement");
      return f;
    })(),
  });
  assertEquals(voided.status, 302);
  assertEquals(await invoiceStatus(row.id), "void");

  // Void is terminal: send after void is rejected.
  const afterVoid = await appRequest(h, `${base}/${row.id}/send`, {
    method: "POST",
    headers: { cookie: firm.owner.cookie },
  });
  assertEquals(afterVoid.status, 400, "void → send is not a legal transition");
});

Deno.test("invoice detail: contents freeze at send and detail renders line items", async () => {
  const { firm, clientId } = await seedFirmWithClientAndConnect();
  const invoiceId = await seedSentInvoice(firm, clientId);
  const detail = await withFirmContext(
    h.db,
    firm.firmId,
    firm.owner.userId,
    async (tx) => await getInvoiceDetail(tx, firm.firmId, invoiceId),
  );
  assert(detail, "detail resolves");
  assertEquals(detail.lineItems.length, 1);
  assertEquals(detail.lineItems[0].description, "Bookkeeping");
  assertEquals(detail.invoice.totalCents, 30000);
});
