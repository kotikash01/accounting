/**
 * Per-firm (and per-identity) rate limiting for the hot, abuse-prone
 * endpoints: auth, upload, and payment initiation (M5 hardening).
 *
 * Fixed-window counters keyed by `(scope, identity)` in a module-level map.
 * Single-instance scope is deliberate: the deployed topology (one Deno
 * container behind Fly/Cloud Run — see fly.toml) makes process-local state
 * authoritative; a multi-instance deployment moves this behind the shared
 * Postgres (documented in docs/RUNBOOK.md) without changing call sites.
 *
 * The decision function is PURE — clock and store are injected — so the
 * enforcement tests run deterministically without sleeping.
 */
import { log } from "./logger.ts";

export interface RateLimitRule {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Maximum requests allowed per window. */
  max: number;
}

/** Named endpoint classes; the route wiring maps endpoints to these. */
export type RateLimitScope = "auth" | "upload" | "payment";

/** Defaults are tuned to legit interactive use with headroom (spec M5). */
export const RATE_LIMIT_RULES: Record<RateLimitScope, RateLimitRule> = {
  auth: { windowMs: 60_000, max: 10 },
  upload: { windowMs: 60_000, max: 20 },
  payment: { windowMs: 60_000, max: 6 },
};

export interface RateLimitDecision {
  allowed: boolean;
  /** Requests still available in the current window. */
  remaining: number;
  /** Epoch ms when the current window resets (Retry-After basis). */
  resetAtMs: number;
}

export interface RateLimitStore {
  /** Read and, when `count` is true, increment the counter for one window. */
  take(scope: RateLimitScope, key: string, windowIndex: number, count: boolean): number;
  now(): number;
}

/** In-memory store: one counter per (scope, key, windowIndex). */
export function createMemoryRateLimitStore(): RateLimitStore {
  const counters = new Map<string, number>();
  return {
    take(scope, key, windowIndex, count) {
      const id = `${scope}:${key}:${windowIndex}`;
      const current = counters.get(id) ?? 0;
      if (count) counters.set(id, current + 1);
      // Prune: a window that ended is dead weight; drop entries lazily so the
      // map cannot grow without bound under churn.
      if (counters.size > 10_000) {
        for (const k of counters.keys()) {
          // Window index is embedded as the last `:`-separated segment.
          const idx = Number(k.slice(k.lastIndexOf(":") + 1));
          const scopePrefix = k.slice(0, k.indexOf(":"));
          const rule = RATE_LIMIT_RULES[scopePrefix as RateLimitScope];
          if (rule && windowIndex - idx > 2) counters.delete(k);
        }
      }
      return current;
    },
    now: () => Date.now(),
  };
}

/**
 * Process-wide store for the live app (single-instance deploy topology).
 * Route modules share this one instance so a scope's budget is global to the
 * process, not per-route. Tests build their own via createMemoryRateLimitStore.
 */
const defaultStore = createMemoryRateLimitStore();

/**
 * Test seam: per-(scope, identity) rule pins. Load tests pin a tiny rule for
 * the ONE identity they hammer, so they can force a 429 without touching the
 * budget of any other identity — safe under `deno test --parallel`, where
 * test files share one process (and therefore one environment). Never use in
 * production code paths.
 */
const identityRulePins = new Map<string, RateLimitRule>();

export function pinIdentityRuleForTests(
  scope: RateLimitScope,
  identity: string,
  rule: RateLimitRule | null,
): void {
  const key = `${scope}:${identity}`;
  if (rule === null) identityRulePins.delete(key);
  else identityRulePins.set(key, rule);
}

/**
 * The effective rule for a scope: RATE_LIMIT_<SCOPE>_PER_MINUTE overrides the
 * default max (tests raise it via tests/test.env so fixture traffic is never
 * limited; production never sets these).
 */
export function activeRule(scope: RateLimitScope): RateLimitRule {
  const override = Deno.env.get(`RATE_LIMIT_${scope.toUpperCase()}_PER_MINUTE`);
  const parsed = override === undefined ? NaN : Number(override);
  if (Number.isInteger(parsed) && parsed > 0) {
    return { windowMs: 60_000, max: parsed };
  }
  return RATE_LIMIT_RULES[scope];
}

/** 429 response when the default store's limit is spent; null = proceed. */
export function enforceDefaultLimit(
  scope: RateLimitScope,
  req: Request,
  firmId?: string,
): Response | null {
  const identity = identityForRequest(req, firmId);
  const decision = consumeRateLimit(
    defaultStore,
    scope,
    identity,
    // A pinned test rule (load-test seam) wins over the env/default rule, so
    // a load test can 429 its ONE identity without touching anyone else.
    identityRulePins.get(`${scope}:${identity}`) ?? activeRule(scope),
  );
  if (decision.allowed) return null;
  const retryAfter = Math.max(1, Math.ceil((decision.resetAtMs - Date.now()) / 1000));
  log("warn", "rate_limited", { scope, retry_after: retryAfter });
  return new Response(
    "Too many requests — please wait a moment and try again.",
    {
      status: 429,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": String(retryAfter),
      },
    },
  );
}

/**
 * Consume one request against a rule. Returns the decision WITHOUT side
 * effects when the limit is already exhausted (rejected requests do not
 * extend or deepen the count).
 */
export function consumeRateLimit(
  store: RateLimitStore,
  scope: RateLimitScope,
  identity: string,
  rule: RateLimitRule = RATE_LIMIT_RULES[scope],
): RateLimitDecision {
  const nowMs = store.now();
  const windowIndex = Math.floor(nowMs / rule.windowMs);
  // Read first: allowed means the counter was UNDER the max at read time
  // (increment only on an allowed request — rejected ones must not deepen
  // the count, and `used <= max` after a no-op read would never reject).
  const current = store.take(scope, identity, windowIndex, false);
  const allowed = current < rule.max;
  const used = allowed ? store.take(scope, identity, windowIndex, true) : current;
  return {
    allowed,
    remaining: Math.max(0, rule.max - used),
    resetAtMs: (windowIndex + 1) * rule.windowMs,
  };
}

/**
 * Identity for a rate-limit scope. Auth endpoints see unauthenticated
 * traffic, so the key is the caller IP (forwarded header first — the app
 * always sits behind a proxy in deploy); firm-scoped endpoints key on the
 * firm id, so one abusive firm cannot lock out another.
 */
export function identityForRequest(
  req: Request,
  firmId?: string,
): string {
  if (firmId) return firmId;
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  // Deno/Request has no socket access; fall back to a shared-bucket identity
  // that still bounds total abuse per endpoint (documented in the runbook).
  return req.headers.get("x-real-ip") ?? "unkeyed";
}
