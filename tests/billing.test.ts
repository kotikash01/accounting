/**
 * M4 acceptance criteria (task: seat billing — plans, Stripe Billing seats,
 * enforcement, upgrade path):
 *  1. Invite at seat limit → 409 + upgrade prompt; two parallel invites with
 *     one remaining seat → exactly one succeeds.
 *  2. Reservation released on expiry/revocation; capacity re-checked at
 *     acceptance.
 *  3. Subscription quantity synced only after local commit; removal decrement
 *     included.
 *  4. Payment failure → grace state (data untouched); new invites frozen when
 *     the grace window ends or the subscription is canceled; recovery re-opens.
 *  5. Reconciliation detects and reports a drifted quantity (and corrects it).
 *
 * Webhook tests go through the same signature-verified, event-id-deduped route
 * as production. The local entitlement snapshot is the enforcement point —
 * Stripe quantities are only asserted as projections.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import postgres from "postgres";
import { closeDb, createDb } from "../src/db/client.ts";
import {
  BillingFrozenError,
  createInvitation,
  redeemInvitation,
  revokeInvitation,
  SeatLimitError,
} from "../src/lib/invites.ts";
import {
  getBillingSnapshot,
  PlanChangeError,
  reconcileSeatQuantities,
  removeFirmMember,
  syncSeatQuantityAfterCommit,
} from "../src/lib/billing.ts";
import {
  appRequest,
  cookieOf,
  getStripeHarness,
  type SeededFirm,
  seedFirm,
  signUpUser,
} from "./harness.ts";

const h = await getStripeHarness();
let counter = 0;

async function newFirm(plan?: string): Promise<SeededFirm> {
  return await seedFirm(h, `Billing Firm ${++counter}`, plan);
}

/** Raw owner-connection SQL: cross-firm reads/columns the app role cannot see. */
async function adminSql<T extends Record<string, unknown>>(query: string): Promise<T[]> {
  const admin = postgres(h.adminUrl, { max: 1 });
  try {
    return await admin.unsafe<T[]>(query) as T[];
  } finally {
    await admin.end({ timeout: 5 });
  }
}

async function setSeatLimit(firmId: string, seatLimit: number): Promise<void> {
  await adminSql(`UPDATE firms SET seat_limit = ${seatLimit} WHERE id = '${firmId}'`);
}

/** Owner session cookie through the real magic-link flow. */
async function sessionFor(email: string): Promise<string> {
  const form = new FormData();
  form.set("email", email);
  await appRequest(h, "/login/magic", { method: "POST", body: form });
  const link = h.magicLinks.at(-1);
  assert(link, "magic link captured");
  const res = await appRequest(h, link.url.replace("http://localhost:8000", ""));
  const cookie = cookieOf(res);
  assert(cookie.length > 0, "session cookie issued");
  return cookie;
}

/** Link a firm to a fake subscription item so quantity syncs have a target. */
async function linkSubscription(firmId: string): Promise<void> {
  await adminSql(
    `UPDATE firms SET stripe_subscription_id = 'sub_${firmId.slice(0, 8)}',
       stripe_subscription_item_id = 'si_${firmId.slice(0, 8)}' WHERE id = '${firmId}'`,
  );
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

async function postWebhook(body: string): Promise<Response> {
  return await appRequest(h, "/webhooks/stripe", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": await stripeSign(body) },
    body,
  });
}

async function firmState(firmId: string): Promise<{
  billing_status: string;
  grace_until: string | null;
  seat_limit: number;
  synced_seat_quantity: number | null;
}> {
  const rows = await adminSql<{
    billing_status: string;
    grace_until: string | null;
    seat_limit: number;
    synced_seat_quantity: number | null;
  }>(
    `SELECT billing_status, grace_until::text, seat_limit, synced_seat_quantity
       FROM firms WHERE id = '${firmId}'`,
  );
  return rows[0];
}

/* ------------------------------------------------------- criterion 1: limits */

Deno.test("criterion 1: invite at seat limit is rejected (409 semantics)", async () => {
  const firm = await newFirm("starter"); // 3 seats: owner uses one
  await setSeatLimit(firm.firmId, 1);

  const err = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "over-limit@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  }).then(
    () => null,
    (e: unknown) => e,
  );
  assert(err instanceof SeatLimitError, "SeatLimitError raised at limit");
  assert(
    err.message.includes("upgrade"),
    "error message carries the upgrade prompt",
  );
});

Deno.test("criterion 1: two parallel invites, one remaining seat — exactly one succeeds", async () => {
  const firm = await newFirm("starter"); // 3 seats, owner uses 1 → one spare after limit=2
  await setSeatLimit(firm.firmId, 2);

  const results = await Promise.allSettled([
    createInvitation(h.db, {
      firmId: firm.firmId,
      email: "racer-a@example.com",
      inviteeType: "internal",
      role: "accountant",
      createdBy: firm.owner.userId,
    }),
    createInvitation(h.db, {
      firmId: firm.firmId,
      email: "racer-b@example.com",
      inviteeType: "internal",
      role: "accountant",
      createdBy: firm.owner.userId,
    }),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assertEquals(fulfilled.length, 1, "exactly one invite wins the last seat");
  assertEquals(rejected.length, 1);
  assert(rejected[0].status === "rejected" && rejected[0].reason instanceof SeatLimitError);
});

/* --------------------------------------- criterion 2: reservation management */

Deno.test("criterion 2: revoking a pending invite releases the reserved seat", async () => {
  const firm = await newFirm("starter");
  await setSeatLimit(firm.firmId, 2);

  const a = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "reserve-a@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await revokeInvitation(h.db, {
    firmId: firm.firmId,
    invitationId: a.invitationId,
    actorId: firm.owner.userId,
  });

  // Seat freed by the revocation — this invite fits again.
  const b = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "reserve-b@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  assert(b.invitationId, "capacity re-opened after revocation");
});

Deno.test("criterion 2: an expired invitation no longer reserves a seat", async () => {
  const firm = await newFirm("starter");
  await setSeatLimit(firm.firmId, 2);

  await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "expiring@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await adminSql(
    `UPDATE invitations SET expires_at = now() - interval '1 hour'
       WHERE firm_id = '${firm.firmId}' AND used_at IS NULL`,
  );

  const again = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "after-expiry@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  assert(again.invitationId, "expired reservation released");
});

Deno.test("criterion 2: acceptance re-checks capacity against current reality", async () => {
  const firm = await newFirm("starter"); // 3 seats
  const joiner = await signUpUser(h, `recheck-${firm.slug}@example.com`);
  const invite = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: joiner.email,
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });

  // Plan shrank between invite and acceptance: the owner alone now fills the
  // limit, so the pending reservation may no longer land.
  await setSeatLimit(firm.firmId, 1);
  await assertRejects(
    () => redeemInvitation(h.db, joiner.userId, invite.rawToken),
    SeatLimitError,
    "seat limit reached",
  );
});

/* ------------------------------------------ criterion 3: quantity projection */

Deno.test("criterion 3: invite increments the subscription quantity after commit; removal decrements", async () => {
  const firm = await newFirm("pro"); // 10 seats
  await linkSubscription(firm.firmId);
  assert(h.stripe, "stripe harness");

  const before =
    h.stripe.calls.filter((c) => (c as { op?: string }).op === "updateSubscriptionItemQuantity")
      .length;

  const invite = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "projected@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  // The route's exact post-commit order: local commit first, projection after.
  await syncSeatQuantityAfterCommit(h.db, h.stripe.client, firm.firmId);

  const calls = h.stripe.calls.slice(before).filter((c) =>
    (c as { op?: string }).op === "updateSubscriptionItemQuantity"
  ) as { quantity: number }[];
  assert(calls.length >= 1, "quantity push happened");
  assertEquals(
    calls[calls.length - 1].quantity,
    2,
    "quantity = active members (owner) + pending invite",
  );

  // The invitation committed BEFORE the sync ran (ordering above) — the local
  // row is authoritative even if Stripe never hears about it.
  const rows = await adminSql<{ id: string }>(
    `SELECT id FROM invitations WHERE id = '${invite.invitationId}'`,
  );
  assertEquals(rows.length, 1, "local commit is authoritative");

  // Removal decrements the projection only after the membership row is gone.
  const joiner = await signUpUser(h, `member-${firm.slug}@example.com`);
  const joinInvite = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: joiner.email,
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await redeemInvitation(h.db, joiner.userId, joinInvite.rawToken);
  await syncSeatQuantityAfterCommit(h.db, h.stripe.client, firm.firmId);

  await removeFirmMember(h.db, h.stripe.client, {
    firmId: firm.firmId,
    userId: joiner.userId,
    actorId: firm.owner.userId,
  });
  const state = await firmState(firm.firmId);
  assertEquals(state.synced_seat_quantity, 2, "removal decrement reached the projection");
});

Deno.test("criterion 3: a failed projection never rolls back the local commit", async () => {
  const firm = await newFirm("pro");
  await linkSubscription(firm.firmId);
  assert(h.stripe, "stripe harness");

  // Local invite goes through; the push afterwards cannot undo it.
  const invite = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "no-undo@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });

  // Simulate Stripe being unreachable for the projection update.
  const throwing = {
    ...h.stripe.client,
    updateSubscriptionItemQuantity() {
      return Promise.reject(new Error("stripe unreachable"));
    },
  } as unknown as Parameters<typeof syncSeatQuantityAfterCommit>[1];
  await syncSeatQuantityAfterCommit(h.db, throwing, firm.firmId); // must not throw

  const rows = await adminSql<{ id: string }>(
    `SELECT id FROM invitations WHERE id = '${invite.invitationId}'`,
  );
  assertEquals(rows.length, 1, "invitation survives the projection failure");
});

/* ------------------------------------------- criterion 4: billing lifecycle */

Deno.test("criterion 4: payment failure opens a grace window; invites freeze only when it ends", async () => {
  const firm = await newFirm("pro");
  await linkSubscription(firm.firmId);
  assert(h.stripe, "stripe harness");
  h.stripe.subscriptionStates.set(`sub_${firm.firmId.slice(0, 8)}`, {
    status: "past_due",
    metadata: { firm_id: firm.firmId },
  });

  // Verified invoice.payment_failed webhook → past_due + fresh grace window.
  const body = webhookEvent(`evt_pf_${firm.slug}`, "invoice.payment_failed", {
    subscription: `sub_${firm.firmId.slice(0, 8)}`,
  });
  const res = await postWebhook(body);
  assertEquals(res.status, 200);

  const afterFailure = await firmState(firm.firmId);
  assertEquals(afterFailure.billing_status, "past_due");
  assert(afterFailure.grace_until !== null, "grace window opened");

  // Data untouched; invites still allowed inside the window.
  const inWindow = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "grace@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  assert(inWindow.invitationId, "grace window keeps invites open");

  // Window ends → new invites freeze, existing data stands.
  await adminSql(
    `UPDATE firms SET grace_until = now() - interval '1 hour' WHERE id = '${firm.firmId}'`,
  );
  await assertRejects(
    () =>
      createInvitation(h.db, {
        firmId: firm.firmId,
        email: "past-window@example.com",
        inviteeType: "internal",
        role: "accountant",
        createdBy: firm.owner.userId,
      }),
    BillingFrozenError,
  );

  // Recovery: an active subscription re-opens invites.
  h.stripe.subscriptionStates.set(`sub_${firm.firmId.slice(0, 8)}`, {
    status: "active",
    metadata: { firm_id: firm.firmId },
  });
  const recovered = webhookEvent(`evt_rec_${firm.slug}`, "customer.subscription.updated", {
    id: `sub_${firm.firmId.slice(0, 8)}`,
    status: "active",
    metadata: { firm_id: firm.firmId },
  });
  await postWebhook(recovered);
  const afterRecovery = await firmState(firm.firmId);
  assertEquals(afterRecovery.billing_status, "active");
  assertEquals(afterRecovery.grace_until, null);
  const reopened = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "recovered@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  assert(reopened.invitationId, "recovered billing re-opens invites");
});

Deno.test("criterion 4: canceled subscription freezes new invites outright", async () => {
  const firm = await newFirm("starter");
  await linkSubscription(firm.firmId);
  assert(h.stripe, "stripe harness");

  const canceled = webhookEvent(`evt_cxl_${firm.slug}`, "customer.subscription.deleted", {
    id: `sub_${firm.firmId.slice(0, 8)}`,
    status: "canceled",
    metadata: { firm_id: firm.firmId },
  });
  const res = await postWebhook(canceled);
  assertEquals(res.status, 200);
  const state = await firmState(firm.firmId);
  assertEquals(state.billing_status, "canceled");

  await assertRejects(
    () =>
      createInvitation(h.db, {
        firmId: firm.firmId,
        email: "frozen@example.com",
        inviteeType: "internal",
        role: "accountant",
        createdBy: firm.owner.userId,
      }),
    BillingFrozenError,
  );
});

Deno.test("criterion 4: a replayed subscription event is an exact no-op (event-id dedupe)", async () => {
  const firm = await newFirm("starter");
  const body = webhookEvent(`evt_dupe_${firm.slug}`, "customer.subscription.updated", {
    id: `sub_${firm.firmId.slice(0, 8)}`,
    status: "active",
    metadata: { firm_id: firm.firmId },
  });
  const first = await postWebhook(body);
  const second = await postWebhook(body);
  assertEquals((await first.json()).deduped, false);
  assertEquals((await second.json()).deduped, true, "replay deduped by event id");
});

/* ------------------------------------------------- criterion 5: reconciliation */

Deno.test("criterion 5: reconciliation detects and corrects a drifted quantity", async () => {
  const firm = await newFirm("pro");
  await linkSubscription(firm.firmId);
  assert(h.stripe, "stripe harness");

  // Local truth: owner + one pending invite = 2. Stripe reports 0 (drift).
  await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "reconciled@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });

  // Reconciliation is a platform job: it runs on the OWNER connection and
  // reads every firm globally — exactly what the app role's RLS forbids.
  const ownerDb = createDb(h.adminUrl);
  try {
    const findings = await reconcileSeatQuantities(ownerDb, h.stripe.client);
    const mine = findings.filter((f) => f.firmId === firm.firmId);
    assertEquals(mine.length, 1);
    const finding = mine[0];
    assertEquals(finding.expected, 2, "expected = active members + pending invites");
    assertEquals(finding.actual, 0, "fake Stripe reported a stale quantity");
    assertEquals(finding.drifted, true);
    assertEquals(finding.corrected, true, "drift corrected through the projection update");
  } finally {
    await closeDb(ownerDb);
  }

  const pushes = h.stripe.calls.filter((c) =>
    (c as { op?: string }).op === "updateSubscriptionItemQuantity"
  ) as { quantity: number }[];
  assert(
    pushes.some((p) => p.quantity === 2),
    "correction pushed the local count to Stripe",
  );
});

/* --------------------------------------------------------------- upgrade path */

Deno.test("upgrade path: plan change follows the seat limit; downgrade blocked below current use", async () => {
  const firm = await newFirm("starter"); // 3 seats
  const cookie = await sessionFor(firm.owner.email);

  // Fill the starter plan: owner + 2 more members = 3 used.
  for (const email of ["p1@example.com", "p2@example.com"]) {
    const joiner = await signUpUser(h, `${email.split("@")[0]}-${firm.slug}@example.com`);
    const invite = await createInvitation(h.db, {
      firmId: firm.firmId,
      email: joiner.email,
      inviteeType: "internal",
      role: "accountant",
      createdBy: firm.owner.userId,
    });
    await redeemInvitation(h.db, joiner.userId, invite.rawToken);
  }

  // Billing page renders the plan desk.
  const page = await appRequest(h, `/f/${firm.slug}/billing`, { headers: { cookie } });
  assertEquals(page.status, 200);
  const text = await page.text();
  assert(text.includes("Billing —"), "billing desk rendered");
  assert(text.includes("starter") && text.includes("pro") && text.includes("scale"));

  // Upgrading via the form raises the seat limit — a 4th member now fits.
  const upgrade = await appRequest(h, `/f/${firm.slug}/billing/plan`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: "plan=pro",
  });
  assertEquals(upgrade.status, 302, "plan change redirects back to the desk");
  const afterUpgrade = await firmState(firm.firmId);
  assertEquals(afterUpgrade.seat_limit, 10);

  const joiner3 = await signUpUser(h, `p3-${firm.slug}@example.com`);
  const invite3 = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: joiner3.email,
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await redeemInvitation(h.db, joiner3.userId, invite3.rawToken);

  // Downgrade back under the new use is refused server-side.
  const downgrade = await appRequest(h, `/f/${firm.slug}/billing/plan`, {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: "plan=starter",
  });
  assertEquals(downgrade.status, 400, "downgrade below current use rejected");
  assertEquals((await firmState(firm.firmId)).seat_limit, 10, "no partial downgrade");
});

Deno.test("removing the owner is refused (last-admin protection)", async () => {
  const firm = await newFirm("starter");
  await assertRejects(
    () =>
      removeFirmMember(h.db, null, {
        firmId: firm.firmId,
        userId: firm.owner.userId,
        actorId: firm.owner.userId,
      }),
    PlanChangeError,
  );
});

/* ------------------------------------------------- snapshot: local only, fast */

Deno.test("billing snapshot reads local state and never contacts Stripe", async () => {
  const firm = await newFirm("starter");
  const stripe = h.stripe;
  assert(stripe, "stripe harness");
  const before = stripe.calls.length;
  const snapshot = await getBillingSnapshot(h.db, firm.firmId);
  assert(snapshot, "snapshot for a seeded firm");
  assertEquals(snapshot.plan, "starter");
  assertEquals(snapshot.seatsUsed, 1);
  assertEquals(snapshot.seatLimit, 3);
  assertEquals(stripe.calls.length, before, "zero Stripe calls while snapshotting");
});
