/**
 * Plans are config, not code (spec: pricing lands after pilot interviews).
 * Enforcement, upgrade prompts and Stripe quantity sync must not depend on
 * these numbers.
 *
 * PRICES (locked placeholder, 2026-12-03): Starter $39 / Pro $99 / Scale $199
 * per accountant seat-month. Only the Stripe seeding/checkout path reads
 * `priceCents`; seat enforcement reads `seats` exclusively, so new pilot
 * numbers are a one-file config change.
 */
export interface Plan {
  seats: number;
  /** Per-seat monthly amount, cents. Placeholder until pilot interviews. */
  priceCents: number;
  currency: "usd";
  interval: "month";
}

export const PLANS: Record<string, Plan> = {
  starter: { seats: 3, priceCents: 3900, currency: "usd", interval: "month" },
  pro: { seats: 10, priceCents: 9900, currency: "usd", interval: "month" },
  scale: { seats: 25, priceCents: 19900, currency: "usd", interval: "month" },
};

export const DEFAULT_PLAN = "starter";

export const PLAN_ORDER = ["starter", "pro", "scale"] as const;

export function planSeats(planName: string): number {
  return PLANS[planName]?.seats ?? PLANS[DEFAULT_PLAN].seats;
}

export function isKnownPlan(planName: string): planName is string {
  return planName in PLANS;
}

/** Stable lookup key so the seeded Stripe Price for a plan is identifiable. */
export function planLookupKey(planName: string): string {
  return `plan-${planName}-per-seat`;
}

export function formatPlanPrice(plan: Plan): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: plan.currency })
    .format(plan.priceCents / 100);
}
