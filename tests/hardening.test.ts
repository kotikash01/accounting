/**
 * M5 hardening: rate-limit enforcement (the load-test criterion — firm-keyed
 * limits on auth, upload and payment endpoints), the audit-trail invariant
 * (no state change without an event row), health endpoints, and structured
 * logging with request-id correlation.
 *
 * Rate-limit load tests pin a tiny rule for the ONE identity they hammer
 * (pinIdentityRuleForTests) — safe under `deno test --parallel`, where test
 * files share one process. tests/test.env raises the RATE_LIMIT_*_PER_MINUTE
 * vars so the REST of the suite's fixture traffic is never limited.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import postgres from "postgres";
import {
  appRequest,
  cookieOf,
  getStripeHarness,
  seedClientWithInvite,
  seedFirm,
  signUpUser,
} from "./harness.ts";
import {
  consumeRateLimit,
  createMemoryRateLimitStore,
  pinIdentityRuleForTests,
  RATE_LIMIT_RULES,
} from "../src/lib/ratelimit.ts";
import { auditStateTrails } from "../src/db/invariants.ts";
import { closeDb, createDb, type Db } from "../src/db/client.ts";
import { log, setLogSink } from "../src/lib/logger.ts";
import { redeemInvitation } from "../src/lib/invites.ts";

// One harness per process: the Stripe variant wires the FAKE Stripe client
// (no stripe-mock needed) so the pay route returns 302 instead of 503. Other
// tests in this file are unaffected by its presence.
const h = await getStripeHarness();

/* ------------------------------------------------------------ rate limits */

/** Deterministic fake clock: full control, no sleeping. */
function fakeClock(startMs = 1_700_000_000_000) {
  let now = startMs;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

Deno.test("rate limit: pure decision allows up to max then rejects within window", () => {
  const store = createMemoryRateLimitStore();
  const clock = fakeClock();
  const rule = { windowMs: 60_000, max: 3 };
  const withClock = { ...store, now: clock.now };

  for (let i = 0; i < 3; i++) {
    const d = consumeRateLimit(withClock, "auth", "firm-1", rule);
    assertEquals(d.allowed, true, `request ${i + 1} should pass`);
  }
  const rejected = consumeRateLimit(withClock, "auth", "firm-1", rule);
  assertEquals(rejected.allowed, false);
  assertEquals(rejected.remaining, 0);
});

Deno.test("rate limit: window reset admits new traffic", () => {
  const store = createMemoryRateLimitStore();
  const clock = fakeClock();
  const rule = { windowMs: 60_000, max: 2 };
  const withClock = { ...store, now: clock.now };

  consumeRateLimit(withClock, "upload", "firm-1", rule);
  consumeRateLimit(withClock, "upload", "firm-1", rule);
  assertEquals(consumeRateLimit(withClock, "upload", "firm-1", rule).allowed, false);

  clock.advance(60_001); // next window
  assertEquals(consumeRateLimit(withClock, "upload", "firm-1", rule).allowed, true);
});

Deno.test("rate limit: rejected requests do not deepen the count", () => {
  const store = createMemoryRateLimitStore();
  const clock = fakeClock();
  const rule = { windowMs: 60_000, max: 1 };
  const withClock = { ...store, now: clock.now };

  consumeRateLimit(withClock, "auth", "k", rule); // 1/1
  for (let i = 0; i < 50; i++) {
    assertEquals(consumeRateLimit(withClock, "auth", "k", rule).allowed, false);
  }
  // The window cannot be locked shut by hammering: count stays at max.
  assertEquals(consumeRateLimit(withClock, "auth", "k", rule).remaining, 0);
});

/* ------------------------------------------- live endpoint enforcement ---- */

/**
 * A firm + a client user with a session cookie (same pattern as
 * invoices.test.ts). Unique per call so parallel workers never collide.
 */
let seedCounter = 0;
async function seedFirmWithClient(prefix: string): Promise<{
  firmId: string;
  slug: string;
  owner: { userId: string };
  clientCookie: string;
  clientId: string;
}> {
  const firm = await seedFirm(h, `${prefix} ${++seedCounter}`);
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
  return {
    firmId: firm.firmId,
    slug: firm.slug,
    owner: firm.owner,
    clientCookie,
    clientId: invite.clientId,
  };
}

Deno.test("rate limit: login endpoint rejects past the auth max (load test)", async () => {
  // Pin a 3/min rule for THIS test's IP only — env and other identities are
  // untouched (safe under --parallel, where test files share one process).
  const ip = "203.0.113.7";
  pinIdentityRuleForTests("auth", ip, { windowMs: 60_000, max: 3 });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await appRequest(h, "/login", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
        body: "email=ratelimit-probe@example.com&password=whatever-entry",
      });
      statuses.push(res.status);
    }
    assertEquals(statuses.filter((s) => s === 429).length, 3, "beyond the max must 429");
    assertEquals(statuses.filter((s) => s === 400).length, 3, "within-limit reaches validation");

    const limited = await appRequest(h, "/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
      body: "email=ratelimit-probe@example.com&password=whatever-entry",
    });
    assertEquals(limited.status, 429);
    const retryAfter = Number(limited.headers.get("retry-after"));
    assert(retryAfter > 0, "429 carries a positive Retry-After");
  } finally {
    pinIdentityRuleForTests("auth", ip, null);
  }
});

Deno.test("rate limit: upload endpoint is firm-keyed (load test)", async () => {
  let uploadFirmId = "";
  try {
    const { firmId, slug, clientCookie } = await seedFirmWithClient("RL Upload");
    uploadFirmId = firmId;
    pinIdentityRuleForTests("upload", firmId, { windowMs: 60_000, max: 2 });
    const start = (cookie: string) =>
      appRequest(h, `/c/${slug}/uploads/start`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          filename: "probe.pdf",
          sizeBytes: 8,
          claimedMime: "application/pdf",
        }),
      });

    assertEquals((await start(clientCookie)).status, 200);
    assertEquals((await start(clientCookie)).status, 200);
    assertEquals((await start(clientCookie)).status, 429, "third upload in the window 429s");
  } finally {
    if (uploadFirmId) pinIdentityRuleForTests("upload", uploadFirmId, null);
  }
});

/** Enable Connect on a firm via the OWNER connection (the app role cannot). */
async function enableConnect(firmId: string, slug: string): Promise<void> {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    await admin.unsafe(
      `UPDATE firms SET stripe_connect_account_id = 'acct_test_${slug}',
       stripe_connect_charges_enabled = true WHERE id = '${firmId}'`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }
}

Deno.test("rate limit: payment endpoint is firm-keyed, firms isolated (load test)", async () => {
  let payFirmId = "";
  try {
    const { firmId, slug, owner, clientCookie, clientId } = await seedFirmWithClient("RL Pay A");
    const other = await seedFirmWithClient("RL Pay B");
    payFirmId = firmId;
    const { createInvoice, transitionInvoice } = await import("../src/lib/invoices.ts");

    // The pay route 503s unless the firm's Connect account is enabled —
    // enable both directly on the owner connection (same as invoices.test.ts).
    await enableConnect(firmId, slug);
    await enableConnect(other.firmId, other.slug);

    // Pin a 2/min rule on firm A ONLY — firm B's budget stays at the default
    // (identity-scoped pin: safe under --parallel, touches no other identity).
    pinIdentityRuleForTests("payment", firmId, { windowMs: 60_000, max: 2 });

    const sentInvoice = async (
      firmId_: string,
      ownerId_: string,
      clientId_: string,
    ): Promise<string> => {
      const due = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
      const created = await createInvoice(h.db, firmId_, ownerId_, {
        clientId: clientId_,
        invoiceNumber: `INV-RL-${++seedCounter}`,
        dueDate: due,
        lineItems: [{ description: "Bookkeeping", quantity: 1, unitAmountCents: 10000 }],
      });
      await transitionInvoice(h.db, firmId_, ownerId_, created.invoiceId, "sent");
      return created.invoiceId;
    };

    const invoiceA = await sentInvoice(firmId, owner.userId, clientId);
    const invoiceB = await sentInvoice(other.firmId, other.owner.userId, other.clientId);
    const pay = (slug_: string, invoiceId: string, cookie: string) =>
      appRequest(h, `/c/${slug_}/invoices/${invoiceId}/pay`, {
        method: "POST",
        headers: { cookie },
      });

    assertEquals((await pay(slug, invoiceA, clientCookie)).status, 302);
    assertEquals((await pay(slug, invoiceA, clientCookie)).status, 302);
    assertEquals(
      (await pay(slug, invoiceA, clientCookie)).status,
      429,
      "firm A's third payment in the window 429s",
    );
    // Firm B's budget is untouched: one abusive firm cannot starve another.
    assertEquals(
      (await pay(other.slug, invoiceB, other.clientCookie)).status,
      302,
      "firm B unaffected by firm A's limit",
    );
  } finally {
    if (payFirmId) pinIdentityRuleForTests("payment", payFirmId, null);
  }
});

Deno.test("rate limit: default rules stay tuned to interactive use", () => {
  assertEquals(RATE_LIMIT_RULES.auth.max, 10);
  assertEquals(RATE_LIMIT_RULES.upload.max, 20);
  assertEquals(RATE_LIMIT_RULES.payment.max, 6);
});

/* ------------------------------------------------------ audit invariants -- */

/** Owner connection for invariant checks: RLS would hide rows from the app role. */
async function withAdminDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const admin = createDb(h.adminUrl);
  try {
    return await fn(admin);
  } finally {
    await closeDb(admin);
  }
}

Deno.test("audit invariant: exercised transitions leave no orphaned state", async () => {
  const { firmId, owner, clientCookie, clientId } = await seedFirmWithClient("Audit Trail");
  void clientCookie;
  const { finalizeUpload, transitionDocument } = await import("../src/lib/documents.ts");
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]); // %PDF-1.4
  const objectKey = `firms/${firmId}/files/${crypto.randomUUID()}`;
  await h.storage.putObject(objectKey, bytes, "application/pdf");
  const finalized = await finalizeUpload(h.db, h.storage, {
    firmId,
    clientId,
    requestId: null,
    documentId: null,
    docType: "tax_return",
    description: "audit trail probe",
    filename: "return.pdf",
    sizeBytes: bytes.length,
    objectKey,
    uploadedBy: owner.userId,
  });
  assertEquals(finalized.status, "uploaded");
  await transitionDocument(h.db, firmId, owner.userId, finalized.documentId, "pending_review");
  await transitionDocument(h.db, firmId, owner.userId, finalized.documentId, "approved");

  const violations = await withAdminDb((admin) => auditStateTrails(admin));
  const relevant = violations.filter((v) => v.entityId === finalized.documentId);
  assertEquals(relevant, []);
});

Deno.test("audit invariant: a document stripped of events is detected", async () => {
  const { firmId, owner, clientCookie, clientId } = await seedFirmWithClient("Audit Broken");
  void clientCookie;
  const { finalizeUpload } = await import("../src/lib/documents.ts");
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
  const objectKey = `firms/${firmId}/files/${crypto.randomUUID()}`;
  await h.storage.putObject(objectKey, bytes, "application/pdf");
  const finalized = await finalizeUpload(h.db, h.storage, {
    firmId,
    clientId,
    requestId: null,
    documentId: null,
    docType: "receipt",
    description: null,
    filename: "receipt.pdf",
    sizeBytes: bytes.length,
    objectKey,
    uploadedBy: owner.userId,
  });

  // Sabotage via the OWNER connection (the app role cannot delete events —
  // that is the point): exactly the corruption the invariant exists to catch.
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    await admin.unsafe(
      `DELETE FROM document_status_events WHERE document_id = '${finalized.documentId}'`,
    );
  } finally {
    await admin.end({ timeout: 5 });
  }

  const violations = await withAdminDb((db) => auditStateTrails(db));
  const flagged = violations.find((v) =>
    v.kind === "document" && v.entityId === finalized.documentId
  );
  assert(flagged !== undefined, "sabotaged document must be flagged");
  assertStringIncludes(flagged.detail, "no status events");
});

/* ------------------------------------------------------ health + logging -- */

Deno.test("health: liveness is plain 200; readiness proves the DB path", async () => {
  const live = await appRequest(h, "/healthz");
  assertEquals(live.status, 200);
  assertEquals(await live.text(), "ok");

  const ready = await appRequest(h, "/healthz/ready");
  assertEquals(ready.status, 200);
  const body = await ready.json();
  assertEquals(body.status, "ready");
  assertEquals(body.db, "up");
});

Deno.test("logging: one JSON line per request, correlated by request_id", async () => {
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  try {
    const res = await appRequest(h, "/healthz");
    assertEquals(res.status, 200);
    const requestId = res.headers.get("x-request-id");
    assert(requestId !== null, "response carries x-request-id");

    const requestLine = lines.reverse().find((l) => l.includes('"event":"request"'));
    assert(requestLine !== undefined, "expected a request log line");
    const parsed = JSON.parse(requestLine);
    assertEquals(parsed.level, "info");
    assertEquals(parsed.path, "/healthz");
    assertEquals(parsed.status, 200);
    assertEquals(typeof parsed.duration_ms, "number");
    assertEquals(parsed.request_id, requestId);
  } finally {
    setLogSink((_level, line) => console.log(line));
  }
});

Deno.test("logging: structured fields survive a warn-level event", () => {
  const lines: string[] = [];
  setLogSink((_level, line) => lines.push(line));
  try {
    log("warn", "rate_limited", { scope: "auth", retry_after: 30 });
    const parsed = JSON.parse(lines[0]);
    assertEquals(parsed.level, "warn");
    assertEquals(parsed.event, "rate_limited");
    assertEquals(parsed.scope, "auth");
    assertEquals(parsed.retry_after, 30);
  } finally {
    setLogSink((_level, line) => console.log(line));
  }
});
