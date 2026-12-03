/**
 * M4: seat billing (spec: Seat billing).
 *
 * Division of authority — Stripe is the billing system, NEVER the authorizer:
 *   * Enforcement reads only the LOCAL entitlement snapshot on the firm row
 *     (plan, seat_limit, billing_status, grace_until) inside one transaction
 *     that locks the firm row first (src/lib/invites.ts).
 *   * The Stripe subscription-item quantity is a billing PROJECTION of the
 *     internal seat count (active members + pending internal invites). It is
 *     pushed AFTER the local transaction commits and repaired by the
 *     periodic reconciliation job — it is never read for a decision.
 *   * Subscription webhook events resolve the firm through OUR OWN metadata
 *     (subscription_data[metadata][firm_id], set at checkout) — the same
 *     trust model as M3 payment webhooks: identifiers come from data we
 *     signed into Stripe objects, never from bare request fields.
 */
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { firmMemberships, firms, planPrices, seatEvents, stripeEvents } from "../db/schema.ts";
import { GRACE_WINDOW_DAYS, internalSeatUse } from "./seats.ts";
import type { StripeClient } from "./payments.ts";
import { isKnownPlan, PLANS, planSeats } from "./plans.ts";
import { setTransactionContext } from "./invoices.ts";

// Enforcement errors live with their enforcement point (seats.ts/invites.ts);
// routes may import any of these names from here.
export { billingBlocksInvites, GRACE_WINDOW_DAYS } from "./seats.ts";
export { BillingFrozenError, SeatLimitError } from "./invites.ts";

/** Raised when a plan change is not allowed (e.g. downgrade below current use). */
export class PlanChangeError extends Error {}

export type BillingStatus = "active" | "past_due" | "canceled";

/* ------------------------------------------------------- billing projection */

/**
 * Push the internal seat count to Stripe as the subscription-item quantity —
 * AFTER the local transaction commits (spec: "sync to Stripe after the local
 * transaction commits; decrement only after member removal commits").
 *
 * Failure surface: this projection must never fail the caller — the local
 * state is already committed and remains authoritative. Errors are logged for
 * ops (never silent) and the periodic reconciliation job repairs any drift.
 */
export async function syncSeatQuantityAfterCommit(
  db: Db,
  stripe: StripeClient | null,
  firmId: string,
): Promise<void> {
  if (!stripe) return;
  try {
    const target = await readQuantityTarget(db, firmId);
    if (!target) return; // no subscription linked (billing not set up) — local-only
    await stripe.updateSubscriptionItemQuantity({
      subscriptionItemId: target.subscriptionItemId,
      quantity: target.quantity,
    });
    await withFirmRow(
      db,
      firmId,
      (tx) =>
        tx.update(firms).set({ syncedSeatQuantity: target.quantity, updatedAt: new Date() }).where(
          eq(firms.id, firmId),
        ),
    );
  } catch (err) {
    // Designed error surface for a post-commit projection: log + reconcile.
    console.error(`[billing] seat quantity sync failed for firm ${firmId}:`, err);
  }
}

/** Read the projection target: subscription item id + current internal count. */
async function readQuantityTarget(
  db: Db,
  firmId: string,
): Promise<{ subscriptionItemId: string; quantity: number } | null> {
  return await withFirmRow(db, firmId, async (tx) => {
    const [firm] = await tx.select({ itemId: firms.stripeSubscriptionItemId }).from(firms).where(
      eq(firms.id, firmId),
    );
    if (!firm?.itemId) return null;
    const seatUse = await internalSeatUse(tx, firmId);
    return { subscriptionItemId: firm.itemId, quantity: seatUse.used };
  });
}

/** Run `fn` in the firm's RLS context (read path for firm billing columns). */
async function withFirmRow<T>(
  db: Db,
  firmId: string,
  fn: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await setTransactionContext(tx, firmId);
    return await fn(tx);
  });
}

/* ---------------------------------------------------------------- plan change */

export interface PlanChangeResult {
  changed: boolean;
  plan: string;
  seatLimit: number;
}

/**
 * Plan change (upgrade path): update the LOCAL snapshot in one transaction —
 * it becomes effective immediately for enforcement — then sync the new price
 * + quantity to Stripe after the commit (prorated by Stripe). Downgrades
 * below the current seat use are rejected locally: Stripe must never become
 * the thing that tells us a plan does not fit.
 */
export async function changeFirmPlan(
  db: Db,
  stripe: StripeClient | null,
  input: { firmId: string; plan: string; actorId: string },
): Promise<PlanChangeResult> {
  if (!isKnownPlan(input.plan)) {
    throw new PlanChangeError(`unknown plan: ${input.plan}`);
  }
  const seats = planSeats(input.plan);

  const { priceId, quantity, changed } = await db.transaction(async (tx) => {
    await setTransactionContext(tx, input.firmId);

    const [firm] = await tx.select({
      id: firms.id,
      plan: firms.plan,
      seatLimit: firms.seatLimit,
    }).from(firms).where(eq(firms.id, input.firmId)).for("update");
    if (!firm) throw new Error("firm not found");

    if (firm.plan === input.plan) {
      return { priceId: null, quantity: 0, changed: false };
    }

    const seatUse = await internalSeatUse(tx, input.firmId);
    if (seats < seatUse.used) {
      throw new PlanChangeError(
        `Cannot downgrade to ${input.plan}: the firm currently uses ${seatUse.used} seats ` +
          `(plan ${input.plan} allows ${seats}). Remove members or pending invites first.`,
      );
    }

    // Global config (no RLS): the Stripe price that bills the new plan.
    const [price] = await tx.select({ priceId: planPrices.stripePriceId })
      .from(planPrices)
      .where(eq(planPrices.plan, input.plan));

    await tx.update(firms).set({ plan: input.plan, seatLimit: seats, updatedAt: new Date() })
      .where(eq(firms.id, input.firmId));
    await tx.insert(seatEvents).values({
      firmId: input.firmId,
      change: 0,
      fromCount: 0,
      toCount: 0,
      reason: `plan_change:${firm.plan}->${input.plan}`,
      actorId: input.actorId,
    });

    return {
      priceId: price?.priceId ?? null,
      quantity: seatUse.used,
      changed: true,
    };
  });

  if (!changed) return { changed: false, plan: input.plan, seatLimit: seats };

  if (stripe && priceId) {
    // Post-commit projection: switch the subscription item to the new plan's
    // price and re-sync the quantity. Failures are logged + reconciled, same
    // surface as every other projection update.
    await syncPlanChangeToStripe(db, stripe, input.firmId, priceId, quantity);
  }
  return { changed: true, plan: input.plan, seatLimit: seats };
}

async function syncPlanChangeToStripe(
  db: Db,
  stripe: StripeClient,
  firmId: string,
  priceId: string,
  quantity: number,
): Promise<void> {
  try {
    const target = await readQuantityTarget(db, firmId);
    if (!target) return;
    await stripe.updateSubscriptionItemQuantity({
      subscriptionItemId: target.subscriptionItemId,
      quantity,
      priceId,
    });
    await withFirmRow(
      db,
      firmId,
      (tx) =>
        tx.update(firms).set({ syncedSeatQuantity: quantity, updatedAt: new Date() }).where(
          eq(firms.id, firmId),
        ),
    );
  } catch (err) {
    console.error(`[billing] plan change sync failed for firm ${firmId}:`, err);
  }
}

/* -------------------------------------------------------------- member removal */

/**
 * Revoke a firm member's active membership (never the owner) and decrement
 * the Stripe projection only AFTER the removal commits (spec criterion 3).
 */
export async function removeFirmMember(
  db: Db,
  stripe: StripeClient | null,
  input: { firmId: string; userId: string; actorId: string },
): Promise<boolean> {
  const removed = await db.transaction(async (tx) => {
    await setTransactionContext(tx, input.firmId);

    const [member] = await tx.select({ role: firmMemberships.role })
      .from(firmMemberships)
      .where(
        and(
          eq(firmMemberships.firmId, input.firmId),
          eq(firmMemberships.userId, input.userId),
          eq(firmMemberships.status, "active"),
        ),
      );
    if (!member) return false;
    if (member.role === "owner") {
      throw new PlanChangeError("The firm owner cannot be removed.");
    }

    await tx.update(firmMemberships)
      .set({ status: "revoked", updatedAt: new Date() })
      .where(
        and(
          eq(firmMemberships.firmId, input.firmId),
          eq(firmMemberships.userId, input.userId),
          eq(firmMemberships.status, "active"),
        ),
      );

    const seatUse = await internalSeatUse(tx, input.firmId);
    await tx.insert(seatEvents).values({
      firmId: input.firmId,
      change: -1,
      fromCount: seatUse.used + 1,
      toCount: seatUse.used,
      reason: "member_removed",
      actorId: input.actorId,
    });
    return true;
  });

  if (removed) await syncSeatQuantityAfterCommit(db, stripe, input.firmId);
  return removed;
}

/* --------------------------------------------------------- webhook processors */

interface SubscriptionShape {
  id: string;
  status: string;
  metadata?: Record<string, string> | null;
  items?: {
    data?: {
      id?: string;
      quantity?: number;
      price?: { id?: string } | null;
    }[];
  };
}

export interface WebhookApplyResult {
  deduped: boolean;
  applied: boolean;
}

/**
 * Apply a verified customer.subscription.created/updated/deleted event.
 *
 * The firm is resolved from the subscription's metadata[firm_id] WE set at
 * checkout — events without it are acknowledged and skipped (no guessing).
 * Locally this (a) links the subscription/item ids on the snapshot and
 * (b) moves billing_status through the lifecycle: active/trialing → active;
 * past_due/unpaid → past_due with a fresh grace window; canceled → canceled.
 * A plan change arrives as a price change on the item: matched against the
 * seeded plan_prices config, the local plan + seat_limit follow.
 */
export async function processSubscriptionEvent(
  db: Db,
  eventId: string,
  eventType: string,
  subscription: SubscriptionShape,
): Promise<WebhookApplyResult> {
  const firmId = subscription.metadata?.firm_id ?? null;
  if (!firmId || !subscription.id) return { deduped: false, applied: false };

  const itemId = subscription.items?.data?.[0]?.id ?? null;
  const priceId = subscription.items?.data?.[0]?.price?.id ?? null;

  return await db.transaction(async (tx) => {
    const inserted = await tx.insert(stripeEvents)
      .values({ eventId, type: eventType, payload: null })
      .onConflictDoNothing({ target: stripeEvents.eventId })
      .returning({ eventId: stripeEvents.eventId });
    if (inserted.length === 0) return { deduped: true, applied: false };

    await setTransactionContext(tx, firmId);

    const [firm] = await tx.select({
      id: firms.id,
      plan: firms.plan,
      billingStatus: firms.billingStatus,
      graceUntil: firms.graceUntil,
    }).from(firms).where(eq(firms.id, firmId)).for("update");
    if (!firm) return { deduped: false, applied: false };

    // Plan change: the item's price maps to a seeded plan config.
    let planPatch: { plan?: string; seatLimit?: number } = {};
    if (priceId) {
      const [price] = await tx.select({ plan: planPrices.plan })
        .from(planPrices)
        .where(eq(planPrices.stripePriceId, priceId));
      if (price && price.plan !== firm.plan) {
        planPatch = { plan: price.plan, seatLimit: planSeats(price.plan) };
      }
    }

    const patch = subscriptionPatch(subscription.status, firm.billingStatus, firm.graceUntil);
    await tx.update(firms).set({
      stripeSubscriptionId: subscription.id,
      ...(itemId ? { stripeSubscriptionItemId: itemId } : {}),
      ...patch,
      ...planPatch,
      updatedAt: new Date(),
    }).where(eq(firms.id, firmId));

    await tx.insert(seatEvents).values({
      firmId,
      change: 0,
      fromCount: 0,
      toCount: 0,
      reason: `subscription_${eventType}:${subscription.status}`,
      actorId: null,
    });

    return { deduped: false, applied: true };
  });
}

function subscriptionPatch(
  status: string,
  currentStatus: string,
  currentGraceUntil: Date | null,
): { billingStatus: string; graceUntil: Date | null } {
  if (status === "active" || status === "trialing") {
    return { billingStatus: "active", graceUntil: null };
  }
  if (status === "past_due" || status === "unpaid") {
    // Entering past_due opens the grace window; an already-past-due firm
    // keeps its original window (retries don't extend the discount period).
    if (currentStatus === "past_due" && currentGraceUntil) {
      return { billingStatus: "past_due", graceUntil: currentGraceUntil };
    }
    return {
      billingStatus: "past_due",
      graceUntil: new Date(Date.now() + GRACE_WINDOW_DAYS * 24 * 60 * 60 * 1000),
    };
  }
  // canceled / incomplete_expired and any unknown status: frozen outright.
  return { billingStatus: "canceled", graceUntil: null };
}

/**
 * Apply a verified invoice.payment_failed event for the PLATFORM subscription.
 * The invoice payload has no firm reference we can trust without a lookup, so
 * the firm is resolved through Stripe's source of truth: retrieve the
 * subscription the invoice belongs to and read OUR metadata from it. If that
 * yields nothing, the event is acknowledged unapplied (Stripe retries).
 */
export async function processInvoicePaymentFailedEvent(
  db: Db,
  stripe: StripeClient,
  eventId: string,
  eventType: string,
  subscriptionId: string | null,
): Promise<WebhookApplyResult> {
  if (!subscriptionId) return { deduped: false, applied: false };
  const subscription = await stripe.retrieveSubscription(subscriptionId);
  const firmId = subscription?.metadata?.firm_id ?? null;
  if (!subscription || !firmId) return { deduped: false, applied: false };

  // Reuse the same dedupe + transition path as subscription events, mapped to
  // the subscription's CURRENT status (past_due/unpaid per Stripe).
  return await processSubscriptionEvent(db, eventId, eventType, {
    id: subscriptionId,
    status: subscription.status,
    metadata: subscription.metadata,
  });
}

/* --------------------------------------------------------------- reconciliation */

export interface ReconciliationFinding {
  firmId: string;
  expected: number;
  actual: number | null;
  drifted: boolean;
  corrected: boolean;
  error?: string;
}

/**
 * Periodic reconciliation (spec criterion 5): compare the internal seat count
 * against the Stripe subscription-item quantity for every firm with a linked
 * subscription, correct any drift through the normal projection update, and
 * report each finding.
 *
 * Runs on the PLATFORM (owner) connection — it reads every firm globally,
 * which is exactly what the app-facing RLS role must never do.
 */
export async function reconcileSeatQuantities(
  db: Db,
  stripe: StripeClient,
): Promise<ReconciliationFinding[]> {
  const firmRows = await db.select({
    firmId: firms.id,
    itemId: firms.stripeSubscriptionItemId,
  }).from(firms).where(sql`${firms.stripeSubscriptionItemId} is not null`);

  const findings: ReconciliationFinding[] = [];
  for (const row of firmRows) {
    try {
      const seatUse = await withFirmRow(db, row.firmId, (tx) => internalSeatUse(tx, row.firmId));
      const item = await stripe.retrieveSubscriptionItem(row.itemId!);
      const expected = seatUse.used;
      const drifted = item.quantity !== null && item.quantity !== expected;
      let corrected = false;
      if (drifted) {
        await stripe.updateSubscriptionItemQuantity({
          subscriptionItemId: row.itemId!,
          quantity: expected,
        });
        await withFirmRow(
          db,
          row.firmId,
          (tx) =>
            tx.update(firms).set({ syncedSeatQuantity: expected, updatedAt: new Date() }).where(
              eq(firms.id, row.firmId),
            ),
        );
        await withFirmRow(db, row.firmId, (tx) =>
          tx.insert(seatEvents).values({
            firmId: row.firmId,
            change: expected - (item.quantity ?? expected),
            fromCount: item.quantity ?? expected,
            toCount: expected,
            reason: `reconciliation_corrected:${item.quantity}->${expected}`,
            actorId: null,
          }));
        corrected = true;
      }
      findings.push({ firmId: row.firmId, expected, actual: item.quantity, drifted, corrected });
    } catch (err) {
      findings.push({
        firmId: row.firmId,
        expected: -1,
        actual: null,
        drifted: false,
        corrected: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return findings;
}

/* ------------------------------------------------------------------ seeding */

export interface SeededPlan {
  plan: string;
  productId: string;
  priceId: string;
  seats: number;
  unitAmountCents: number;
}

/**
 * Seed Stripe prices from the locked placeholder config (plans.ts) and cache
 * them in the global plan_prices table. Idempotent: a plan that already has a
 * row is skipped, so startup and CI can call this freely. Enforcement never
 * reads the amounts — a pricing change after pilot interviews is a config
 * edit plus a re-seed.
 */
export async function seedPlanPrices(db: Db, stripe: StripeClient): Promise<SeededPlan[]> {
  const seeded: SeededPlan[] = [];
  for (const [planName, plan] of Object.entries(PLANS)) {
    const existing = await db.select({ plan: planPrices.plan }).from(planPrices).where(
      eq(planPrices.plan, planName),
    );
    if (existing.length > 0) continue;
    const created = await stripe.createPerSeatPrice({
      plan: planName,
      lookupKey: `plan-${planName}-per-seat`,
      unitAmountCents: plan.priceCents,
      currency: plan.currency,
      interval: plan.interval,
    });
    await db.insert(planPrices).values({
      plan: planName,
      stripeProductId: created.productId,
      stripePriceId: created.priceId,
      seats: plan.seats,
      unitAmountCents: plan.priceCents,
      currency: plan.currency,
    }).onConflictDoNothing();
    seeded.push({
      plan: planName,
      productId: created.productId,
      priceId: created.priceId,
      seats: plan.seats,
      unitAmountCents: plan.priceCents,
    });
  }
  return seeded;
}

/* ------------------------------------------------------------------ checkout */

export interface BillingSnapshot {
  plan: string;
  seatLimit: number;
  seatsUsed: number;
  billingStatus: string;
  graceUntil: Date | null;
  hasSubscription: boolean;
}

/** Local entitlement snapshot for the billing page (never consults Stripe). */
export async function getBillingSnapshot(db: Db, firmId: string): Promise<BillingSnapshot | null> {
  return await withFirmRow(db, firmId, async (tx) => {
    const [firm] = await tx.select({
      plan: firms.plan,
      seatLimit: firms.seatLimit,
      billingStatus: firms.billingStatus,
      graceUntil: firms.graceUntil,
      itemId: firms.stripeSubscriptionItemId,
    }).from(firms).where(eq(firms.id, firmId));
    if (!firm) return null;
    const seatUse = await internalSeatUse(tx, firmId);
    return {
      plan: firm.plan,
      seatLimit: firm.seatLimit,
      seatsUsed: seatUse.used,
      billingStatus: firm.billingStatus,
      graceUntil: firm.graceUntil,
      hasSubscription: firm.itemId !== null,
    };
  });
}

/**
 * Start (or restart) the firm's subscription checkout: ensure a platform
 * customer exists, then open a subscription-mode Checkout session whose
 * subscription carries metadata[firm_id] — the handle every later webhook
 * uses to resolve the firm.
 */
export async function startSubscriptionCheckout(
  db: Db,
  stripe: StripeClient,
  input: { firmId: string; email: string; name: string; plan: string; origin: string },
): Promise<{ url: string }> {
  if (!isKnownPlan(input.plan)) throw new PlanChangeError(`unknown plan: ${input.plan}`);

  const priceId = await db.transaction(async (tx) => {
    const [price] = await tx.select({ priceId: planPrices.stripePriceId })
      .from(planPrices)
      .where(eq(planPrices.plan, input.plan));
    if (!price) {
      throw new PlanChangeError("Billing prices are not seeded yet.");
    }
    return price.priceId;
  });

  const customerId = await ensureCustomer(db, stripe, input);

  const session = await stripe.createSubscriptionCheckoutSession({
    firmId: input.firmId,
    customerId,
    priceId,
    successUrl: `${input.origin}/billing/return?status=success`,
    cancelUrl: `${input.origin}/billing/return?status=canceled`,
  });
  return { url: session.url };
}

async function ensureCustomer(
  db: Db,
  stripe: StripeClient,
  input: { firmId: string; email: string; name: string },
): Promise<string> {
  const existing = await withFirmRow(
    db,
    input.firmId,
    (tx) =>
      tx.select({ customerId: firms.stripeCustomerId }).from(firms).where(
        eq(firms.id, input.firmId),
      ),
  );
  if (existing[0]?.customerId) return existing[0].customerId;

  const { customerId } = await stripe.createCustomer({
    firmId: input.firmId,
    email: input.email,
    name: input.name,
  });
  await withFirmRow(
    db,
    input.firmId,
    (tx) =>
      tx.update(firms).set({ stripeCustomerId: customerId, updatedAt: new Date() }).where(
        eq(firms.id, input.firmId),
      ),
  );
  return customerId;
}
