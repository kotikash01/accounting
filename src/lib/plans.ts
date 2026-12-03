/**
 * Plans are config, not code (spec: pricing lands after pilot interviews).
 * Enforcement, upgrade prompts and Stripe quantity sync must not depend on
 * these numbers.
 */
export interface Plan {
  seats: number;
}

export const PLANS: Record<string, Plan> = {
  starter: { seats: 3 },
  pro: { seats: 10 },
  scale: { seats: 25 },
};

export const DEFAULT_PLAN = "starter";

export function planSeats(planName: string): number {
  return PLANS[planName]?.seats ?? PLANS[DEFAULT_PLAN].seats;
}
