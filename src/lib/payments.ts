/**
 * Stripe integration for M3: Connect DIRECT CHARGES for client invoice
 * payments, plus webhook signature verification and event handling.
 *
 * Stripe API calls sit behind the `StripeClient` interface (same pattern as
 * Storage): production and CI talk to a real endpoint (stripe-mock in CI via
 * STRIPE_API_BASE), unit tests inject a fake. Webhook signature verification
 * is implemented HERE (not via the stripe-node SDK) so Deno needs no Node
 * crypto shims; it mirrors stripe-node's scheme exactly —
 *   Stripe-Signature: t=<unix-ts>,v1=<hex hmac>
 *   signed content = "{t}.{rawBody}"
 *   key = the whsec_ secret AS GIVEN (stripe-node uses the string raw — no
 *   base64 decode; verified against stripe-node src/crypto/NodeCryptoProvider.ts)
 *   compare = constant-time, timestamp tolerance 300s by default.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { firms, paymentAttempts, stripeEvents } from "../db/schema.ts";
import { markPaidByWebhook, setTransactionContext } from "./invoices.ts";

export interface StripeClient {
  /**
   * Create a Checkout Session that charges the client on the FIRM's Connect
   * account (direct charge: `stripe-account` names the charge target; no
   * application_fee_amount is ever sent — the platform takes no cut in v1).
   */
  createInvoiceCheckoutSession(input: {
    firmId: string;
    firmConnectAccountId: string;
    invoiceId: string;
    invoiceNumber: string;
    description: string;
    amountCents: number;
    currency: string;
    customerEmail: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ sessionId: string; url: string }>;
}

export interface StripeConfig {
  secretKey: string;
  /** Override for stripe-mock (CI): e.g. http://localhost:12111 */
  apiBase?: string;
  webhookSecret: string;
}

export function stripeConfigFromEnv(): StripeConfig | null {
  const secretKey = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
  if (!secretKey) return null;
  return {
    secretKey,
    apiBase: Deno.env.get("STRIPE_API_BASE") ?? undefined,
    webhookSecret: Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "",
  };
}

/**
 * Minimal Stripe REST client over fetch (form-encoded). Only what M3 needs:
 * Checkout Sessions created ON a connected account (direct charges).
 */
export function createStripeClient(config: StripeConfig): StripeClient {
  const apiBase = config.apiBase ?? "https://api.stripe.com";
  return {
    async createInvoiceCheckoutSession(input) {
      const form = new URLSearchParams({
        mode: "payment",
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": input.currency,
        "line_items[0][price_data][unit_amount]": String(input.amountCents),
        "line_items[0][price_data][product_data][name]": input.description,
        customer_email: input.customerEmail,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        // OUR OWN metadata is how the webhook later finds the firm/invoice —
        // the request fields of a webhook call are never trusted for that.
        client_reference_id: input.invoiceId,
        "metadata[invoice_id]": input.invoiceId,
        "metadata[firm_id]": input.firmId,
      });
      const res = await fetch(`${apiBase}/v1/checkout/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.secretKey}`,
          // Direct charge: act on the firm's connected account.
          "stripe-account": input.firmConnectAccountId,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      if (!res.ok) {
        throw new Error(`stripe checkout session failed: ${res.status} ${await res.text()}`);
      }
      const session = await res.json();
      return { sessionId: session.id, url: session.url };
    },
  };
}

/* -------------------------------------------------------- webhook signatures */

export class SignatureVerificationError extends Error {}

/** Parse `t=...,v1=...` into its parts (throws on malformed headers). */
export function parseStripeSignatureHeader(
  header: string,
): { timestamp: number; signatures: string[] } {
  let timestamp = -1;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") timestamp = Number(value);
    if (key === "v1") signatures.push(value);
  }
  if (!Number.isFinite(timestamp) || timestamp < 0 || signatures.length === 0) {
    throw new SignatureVerificationError("malformed stripe-signature header");
  }
  return { timestamp, signatures };
}

function hexEncode(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string equality (XOR accumulate, no early exit on content). */
export function secureEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export interface VerifyOptions {
  /** Seconds of allowed clock skew (stripe-node default: 300). 0 disables. */
  toleranceSeconds?: number;
  /** Override "now" for tests. */
  nowMs?: number;
}

/**
 * Verify a Stripe webhook signature over the RAW request body (WebCrypto
 * HMAC-SHA256). Mirrors stripe-node semantics; throws
 * SignatureVerificationError on any mismatch, including stale timestamps —
 * a replayed capture from hours ago must never verify.
 */
export async function verifyStripeSignature(
  rawBody: string,
  header: string,
  secret: string,
  opts: VerifyOptions = {},
): Promise<void> {
  const { timestamp, signatures } = parseStripeSignatureHeader(header);

  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const macBuffer = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${rawBody}`),
  );
  const mac = hexEncode(new Uint8Array(macBuffer));
  const match = signatures.some((sig) => secureEqual(mac, sig));
  if (!match) throw new SignatureVerificationError("signature mismatch");

  const tolerance = opts.toleranceSeconds ?? 300;
  if (tolerance > 0) {
    const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
    if (nowSec - timestamp > tolerance) {
      throw new SignatureVerificationError("timestamp outside the tolerance zone");
    }
  }
}

/* --------------------------------------------------------- event processing */

export interface InvoiceEventData {
  invoiceId: string;
  firmId: string;
  paymentIntentId: string;
  sessionId: string | null;
}

/**
 * Recover WHICH invoice a payment event is for. The webhook route calls this
 * only AFTER signature verification, and both ids come from the checkout
 * session metadata WE set at creation (metadata.invoice_id / metadata.firm_id,
 * falling back to client_reference_id) — never from a bare, unsigned request
 * field. No database read is needed here: the processing transaction scopes
 * itself with the firm id, and markPaidByWebhook simply applies zero rows if
 * the invoice is not in that firm (fail-closed by construction).
 */
export function resolveInvoiceEventData(
  data: {
    firmId: string | null | undefined;
    invoiceId: string;
    paymentIntent: string;
    sessionId: string | null;
  },
): InvoiceEventData | null {
  if (!data.firmId || !data.invoiceId) return null;
  return {
    invoiceId: data.invoiceId,
    firmId: data.firmId,
    paymentIntentId: data.paymentIntent,
    sessionId: data.sessionId,
  };
}

/**
 * Apply a verified payment_intent.succeeded / invoice.paid event inside ONE
 * transaction: the dedupe insert comes first — a PK conflict means this
 * exact event was already processed and the whole thing no-ops (replay-safe,
 * spec acceptance criterion 2) — then the invoice moves to paid through the
 * webhook-only transition, then the payment attempt outcome is recorded.
 * Dedupe + state change commit atomically, so a crash retries safely.
 */
export async function processPaymentSucceededEvent(
  db: Db,
  eventId: string,
  eventType: string,
  data: InvoiceEventData,
): Promise<{ deduped: boolean; applied: boolean }> {
  return await db.transaction(async (tx) => {
    const inserted = await tx.insert(stripeEvents)
      .values({ eventId, type: eventType, payload: null })
      .onConflictDoNothing({ target: stripeEvents.eventId })
      .returning({ eventId: stripeEvents.eventId });
    if (inserted.length === 0) return { deduped: true, applied: false };

    await setTransactionContext(tx, data.firmId);

    if (data.sessionId) {
      // Outcome recorded on the attempt row; the invoice row itself only
      // moves through the state machine below (attempts ≠ status).
      await tx.update(paymentAttempts)
        .set({
          status: "succeeded",
          stripePaymentIntentId: data.paymentIntentId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(paymentAttempts.firmId, data.firmId),
            eq(paymentAttempts.stripeSessionId, data.sessionId),
          ),
        );
    }

    const result = await markPaidByWebhook(tx, data.firmId, data.invoiceId, data.paymentIntentId);
    return { deduped: false, applied: result.applied };
  });
}

/** Record a failed/canceled checkout attempt (verified webhook side). */
export async function processPaymentFailedEvent(
  db: Db,
  eventId: string,
  eventType: string,
  data: InvoiceEventData & { reason: string },
): Promise<{ deduped: boolean }> {
  return await db.transaction(async (tx) => {
    const inserted = await tx.insert(stripeEvents)
      .values({ eventId, type: eventType, payload: null })
      .onConflictDoNothing({ target: stripeEvents.eventId })
      .returning({ eventId: stripeEvents.eventId });
    if (inserted.length === 0) return { deduped: true };

    await setTransactionContext(tx, data.firmId);
    if (data.sessionId) {
      await tx.update(paymentAttempts)
        .set({
          status: eventType === "checkout.session.expired" ? "canceled" : "failed",
          errorMessage: data.reason,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(paymentAttempts.firmId, data.firmId),
            eq(paymentAttempts.stripeSessionId, data.sessionId),
          ),
        );
    }
    return { deduped: false };
  });
}

/** The firm's Connect account — read inside the firm's RLS context. */
export async function getFirmConnectAccount(
  db: Db,
  firmId: string,
): Promise<{ connectAccountId: string | null; chargesEnabled: boolean } | null> {
  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId);
    const [row] = await tx.select({
      connectAccountId: firms.stripeConnectAccountId,
      chargesEnabled: firms.stripeConnectChargesEnabled,
    })
      .from(firms)
      .where(and(eq(firms.id, firmId)));
    return row ?? null;
  });
}
