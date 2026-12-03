/**
 * Stripe webhook endpoint.
 *
 * Security model (spec: Invoices and payment; acceptance criterion 2):
 *  1. The RAW body is read before any parsing — signature verification runs
 *     over the exact bytes Stripe signed.
 *  2. verifyStripeSignature (HMAC-SHA256, whsec_ secret, 300s tolerance,
 *     constant-time compare) gates EVERYTHING: an unverified request is 400
 *     and touches no state.
 *  3. Identifiers used to find the invoice (firm + invoice ids) come from the
 *     checkout session's metadata WE set at creation — never from bare
 *     request fields, and without any unscoped database read.
 *  4. The event-id dedupe row is inserted in the SAME transaction as the
 *     state change, so replays are exact no-ops and a crash never loses or
 *     double-applies an event.
 */
import type { PortalApp } from "../app.ts";
import type { AppDeps } from "../middleware/tenant.ts";
import { json } from "../http/html.ts";
import {
  processPaymentFailedEvent,
  processPaymentSucceededEvent,
  resolveInvoiceEventData,
  SignatureVerificationError,
  verifyStripeSignature,
} from "../lib/payments.ts";
import { processInvoicePaymentFailedEvent, processSubscriptionEvent } from "../lib/billing.ts";

interface CheckoutSessionShape {
  id: string;
  client_reference_id?: string | null;
  metadata?: Record<string, string> | null;
  status?: unknown;
  subscription?: unknown;
  items?: unknown;
}

interface SubscriptionItemsShape {
  data?: {
    id?: string;
    quantity?: number;
    price?: { id?: string } | null;
  }[];
}

interface PaymentIntentShape {
  id: string;
  metadata?: Record<string, string> | null;
}

interface EventShape {
  id: string;
  type: string;
  data?: { object?: unknown };
}

/** Extract our ids from the session object we created at Pay time. */
function eventTargetFromSession(
  session: CheckoutSessionShape,
): { firmId: string | null; invoiceId: string | null } {
  return {
    firmId: session.metadata?.firm_id ?? null,
    invoiceId: session.metadata?.invoice_id ?? session.client_reference_id ?? null,
  };
}

/** Register the Stripe webhook route on the Fresh app. */
export function registerWebhookRoutes(app: PortalApp, deps: AppDeps): void {
  app.post("/webhooks/stripe", async (ctx) => {
    if (!deps.stripe) {
      // Not configured: 501 so Stripe retries later rather than dropping.
      return json({ error: "webhooks not configured" }, 501);
    }
    const rawBody = await ctx.req.text();
    const signatureHeader = ctx.req.headers.get("stripe-signature") ?? "";
    try {
      await verifyStripeSignature(rawBody, signatureHeader, deps.stripe.webhookSecret);
    } catch (err) {
      if (err instanceof SignatureVerificationError) {
        return json({ error: `signature verification failed: ${err.message}` }, 400);
      }
      throw err;
    }

    let event: EventShape;
    try {
      event = JSON.parse(rawBody) as EventShape;
    } catch {
      return json({ error: "invalid payload" }, 400);
    }
    if (!event.id || !event.type) {
      return json({ error: "invalid payload" }, 400);
    }

    const object = event.data?.object as
      | (CheckoutSessionShape & { payment_intent?: string; reason?: string }) & PaymentIntentShape
      | undefined;
    if (!object) return json({ received: true, ignored: "no object" });

    switch (event.type) {
      case "checkout.session.completed": {
        // The session completed; the charge state still comes from the
        // payment_intent events below — record the intent id on the attempt.
        const target = eventTargetFromSession(object);
        const data = resolveInvoiceEventData({
          firmId: target.firmId,
          invoiceId: target.invoiceId ?? "",
          paymentIntent: typeof object.payment_intent === "string" ? object.payment_intent : "",
          sessionId: object.id,
        });
        if (!data) return json({ received: true, ignored: "no invoice reference" });
        const result = await processPaymentSucceededEvent(
          deps.db,
          event.id,
          event.type,
          data,
        );
        return json({ received: true, ...result });
      }
      case "payment_intent.succeeded":
      case "invoice.paid": {
        const data = resolveInvoiceEventData({
          firmId: object.metadata?.firm_id,
          invoiceId: object.metadata?.invoice_id ?? object.metadata?.client_reference_id ?? "",
          paymentIntent: object.id,
          sessionId: null,
        });
        if (!data) return json({ received: true, ignored: "no invoice reference" });
        const result = await processPaymentSucceededEvent(deps.db, event.id, event.type, data);
        return json({ received: true, ...result });
      }
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const target = eventTargetFromSession(object);
        const data = resolveInvoiceEventData({
          firmId: target.firmId,
          invoiceId: target.invoiceId ?? "",
          paymentIntent: typeof object.payment_intent === "string" ? object.payment_intent : "",
          sessionId: object.id,
        });
        if (!data) return json({ received: true, ignored: "no invoice reference" });
        const result = await processPaymentFailedEvent(deps.db, event.id, event.type, {
          ...data,
          reason: event.type,
        });
        return json({ received: true, ...result });
      }

      /* ------------------------------------------------ M4: seat billing */

      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        // The firm comes from the subscription's metadata[firm_id] WE set at
        // checkout — events without it are acknowledged, not guessed.
        const result = await processSubscriptionEvent(deps.db, event.id, event.type, {
          id: object.id,
          status: typeof object.status === "string" ? object.status : "",
          metadata: object.metadata ?? null,
          items: object.items as SubscriptionItemsShape | undefined,
        });
        return json({ received: true, ...result });
      }
      case "invoice.payment_failed": {
        // Platform subscription payment failure: resolve the firm through
        // Stripe's source of truth (the subscription's metadata), never the
        // payload's bare fields.
        const subscriptionId = typeof object.subscription === "string" ? object.subscription : null;
        const result = await processInvoicePaymentFailedEvent(
          deps.db,
          deps.stripe.client,
          event.id,
          event.type,
          subscriptionId,
        );
        return json({ received: true, ...result });
      }
      default:
        return json({ received: true, ignored: event.type });
    }
  });
}
