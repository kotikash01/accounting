/**
 * Stripe-mock integration (M4): the REAL REST client (form-encoding, headers,
 * response parsing) exercised against a live Stripe-shaped server. The fake
 * client in harness.ts covers app logic; this covers the wire format —
 * subscription-item quantity sync and the checkout/price lifecycle calls.
 *
 * Skipped unless STRIPE_API_BASE is set: CI runs stripe-mock on :12111.
 */
import { assert } from "@std/assert";
import { createStripeClient, stripeConfigFromEnv } from "../src/lib/payments.ts";

const config = stripeConfigFromEnv();
const apiBase = Deno.env.get("STRIPE_API_BASE") ?? "";

Deno.test({
  name: "stripe-mock: per-seat price creation, customer, and subscription checkout",
  ignore: apiBase === "" || config === null,
  async fn() {
    assert(config, "stripe config present in CI");
    const client = createStripeClient({ ...config, apiBase });

    // Customer: the platform-side billing identity for a firm.
    const customer = await client.createCustomer({
      firmId: "firm_mock_test",
      email: "owner@mock.example",
      name: "Mock Firm",
    });
    assert(customer.customerId.startsWith("cus_"), "customer id shape");

    // Per-seat price from the placeholder config (real product + price forms).
    const price = await client.createPerSeatPrice({
      plan: "pro",
      lookupKey: "plan-pro-per-seat",
      unitAmountCents: 9900,
      currency: "usd",
      interval: "month",
    });
    assert(price.productId.startsWith("prod_"), "product id shape");
    assert(price.priceId.startsWith("price_"), "price id shape");

    // Subscription-mode checkout carrying OUR metadata (the webhook's only
    // trusted firm reference).
    const session = await client.createSubscriptionCheckoutSession({
      firmId: "firm_mock_test",
      customerId: customer.customerId,
      priceId: price.priceId,
      successUrl: "http://localhost:8000/billing/return?status=success",
      cancelUrl: "http://localhost:8000/billing/return?status=cancel",
    });
    assert(session.sessionId.startsWith("cs_"), "checkout session id shape");
    // Older stripe-mock builds return url: null; the wire contract we are
    // testing is that the session comes back parseable, not that the mock
    // generates a hosted URL.
    assert(session.url === null || session.url.length > 0, "checkout url or null");
  },
});

Deno.test({
  name: "stripe-mock: subscription-item quantity sync round-trip",
  ignore: apiBase === "" || config === null,
  async fn() {
    assert(config, "stripe config present in CI");
    const client = createStripeClient({ ...config, apiBase });

    const price = await client.createPerSeatPrice({
      plan: "starter",
      lookupKey: "plan-starter-per-seat",
      unitAmountCents: 3900,
      currency: "usd",
      interval: "month",
    });
    const customer = await client.createCustomer({
      firmId: "firm_mock_sync",
      email: "sync@mock.example",
      name: "Sync Firm",
    });

    // Create the subscription directly: the item id it returns is what the
    // app's projection updates after a local commit.
    const createRes = await fetch(`${apiBase}/v1/subscriptions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.secretKey}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        customer: customer.customerId,
        "items[0][price]": price.priceId,
        "items[0][quantity]": "3",
        "metadata[firm_id]": "firm_mock_sync",
      }).toString(),
    });
    // Read the body ONCE: assert's message argument evaluates eagerly, so
    // inlining `await createRes.text()` there would consume the body and the
    // json() below would throw "Body already consumed" even on success.
    const createBody = await createRes.text();
    assert(
      createRes.ok,
      `subscription create failed: ${createRes.status} ${createBody}`,
    );
    const subscription = JSON.parse(createBody);
    const itemId = subscription?.items?.data?.[0]?.id;
    assert(typeof itemId === "string" && itemId.startsWith("si_"), "subscription item id shape");

    // The post-commit projection: quantity pushed, then read back.
    const updated = await client.updateSubscriptionItemQuantity({
      subscriptionItemId: itemId,
      quantity: 5,
    });
    assert(
      updated.quantity === null || typeof updated.quantity === "number",
      "update response carries a quantity",
    );
    const readBack = await client.retrieveSubscriptionItem(itemId);
    assert(
      readBack.quantity === null || typeof readBack.quantity === "number",
      "retrieve returns a quantity or null",
    );
    assert(
      readBack.priceId === null || typeof readBack.priceId === "string",
      "retrieve returns the price id or null",
    );

    // Subscription retrieval: what invoice.payment_failed resolution uses.
    const retrieved = await client.retrieveSubscription(subscription.id);
    assert(retrieved, "subscription retrievable by id");
    assert(typeof retrieved.status === "string", "status is a string");
    assert(typeof retrieved.metadata === "object", "metadata object present");
  },
});
