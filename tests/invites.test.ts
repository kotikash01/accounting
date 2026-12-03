/**
 * Acceptance criterion 4 (M1): invitation tokens are hashed at rest, single-use,
 * expiring — the redeem-twice test fails. Also covers the seat-reservation
 * behavior that pending invitations carry.
 *
 * Every direct read/write runs inside an RLS context (withFirmContext /
 * withUserContext): tenant tables are invisible to context-less queries by
 * design, so the tests exercise the same access path production code uses.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { eq } from "drizzle-orm";
import { clientAccess, firmMemberships, invitations } from "../src/db/schema.ts";
import { withFirmContext, withUserContext } from "../src/db/tenant.ts";
import {
  createInvitation,
  hashToken,
  InvalidInvitationError,
  redeemInvitation,
  SeatLimitError,
} from "../src/lib/invites.ts";
import {
  getHarness,
  seedClientWithInvite,
  type SeededFirm,
  seedFirm,
  signUpUser,
} from "./harness.ts";

const h = await getHarness();
let firmCounter = 0;

/** Fresh firm per test: seat capacity starts at the plan limit, not shared. */
async function newFirm(plan?: string): Promise<SeededFirm> {
  return await seedFirm(h, `Invite Firm ${++firmCounter}`, plan);
}

Deno.test("tokens are stored hashed, never raw", async () => {
  const firm = await newFirm();
  const { rawToken } = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "hashed@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await withFirmContext(h.db, firm.firmId, null, async (tx) => {
    const [row] = await tx.select().from(invitations).where(
      eq(invitations.tokenHash, hashToken(rawToken)),
    );
    assert(row, "invitation stored under its hash");
    const allRows = await tx.select().from(invitations);
    assert(
      allRows.every((r) => !JSON.stringify(r).includes(rawToken)),
      "raw token must not appear anywhere in the stored row",
    );
  });
});

Deno.test("criterion 4: redeem-twice fails (sequential)", async () => {
  const firm = await newFirm();
  const joiner = await signUpUser(h, `seq-${firm.slug}@example.com`);
  const { rawToken } = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: joiner.email,
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });

  await redeemInvitation(h.db, joiner.userId, rawToken);
  await assertRejects(
    () => redeemInvitation(h.db, joiner.userId, rawToken),
    InvalidInvitationError,
  );
});

Deno.test("criterion 4: redeem-twice fails (concurrent)", async () => {
  const firm = await newFirm();
  const joiner = await signUpUser(h, `conc-${firm.slug}@example.com`);
  const { rawToken } = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: joiner.email,
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });

  const results = await Promise.allSettled([
    redeemInvitation(h.db, joiner.userId, rawToken),
    redeemInvitation(h.db, joiner.userId, rawToken),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assertEquals(fulfilled.length, 1, "exactly one concurrent redemption succeeds");
  assertEquals(rejected.length, 1);
  assert(
    rejected[0].status === "rejected" && rejected[0].reason instanceof InvalidInvitationError,
  );

  // Only one membership was created.
  await withUserContext(h.db, joiner.userId, async (tx) => {
    const memberships = await tx.select().from(firmMemberships);
    assertEquals(memberships.length, 1);
  });
});

Deno.test("unknown, expired and revoked tokens all fail", async () => {
  const firm = await newFirm();
  const joiner = await signUpUser(h, `fail-${firm.slug}@example.com`);
  await assertRejects(
    () => redeemInvitation(h.db, joiner.userId, "not-a-real-token"),
    InvalidInvitationError,
  );

  const expired = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "expired@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await withFirmContext(h.db, firm.firmId, null, (tx) =>
    tx.update(invitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(invitations.tokenHash, hashToken(expired.rawToken))));
  await assertRejects(
    () => redeemInvitation(h.db, joiner.userId, expired.rawToken),
    InvalidInvitationError,
  );

  const revoked = await createInvitation(h.db, {
    firmId: firm.firmId,
    email: "revoked@example.com",
    inviteeType: "internal",
    role: "accountant",
    createdBy: firm.owner.userId,
  });
  await withFirmContext(h.db, firm.firmId, null, (tx) =>
    tx.update(invitations)
      .set({ revokedAt: new Date() })
      .where(eq(invitations.tokenHash, hashToken(revoked.rawToken))));
  await assertRejects(
    () => redeemInvitation(h.db, joiner.userId, revoked.rawToken),
    InvalidInvitationError,
  );
});

Deno.test("client invitations grant client_access, not a membership", async () => {
  const firm = await newFirm();
  const clientUser = await signUpUser(h, `client-${firm.slug}@example.com`);
  const client = await seedClientWithInvite(
    h,
    firm.firmId,
    clientUser.email,
    firm.owner.userId,
  );
  await redeemInvitation(h.db, clientUser.userId, client.inviteToken);

  await withUserContext(h.db, clientUser.userId, async (tx) => {
    const access = await tx.select().from(clientAccess);
    assertEquals(access.length, 1);
    const memberships = await tx.select().from(firmMemberships);
    assertEquals(memberships, []);
  });

  // Second redemption of the same client invite is also blocked.
  await assertRejects(
    () => redeemInvitation(h.db, clientUser.userId, client.inviteToken),
    InvalidInvitationError,
  );
});

Deno.test("pending internal invitations reserve seats at the limit", async () => {
  const firm = await newFirm("starter");
  // starter = 3 seats: owner (1) + two pending invites fill the plan.
  for (const email of ["d1@example.com", "d2@example.com"]) {
    await createInvitation(h.db, {
      firmId: firm.firmId,
      email,
      inviteeType: "internal",
      role: "accountant",
      createdBy: firm.owner.userId,
    });
  }
  await assertRejects(
    () =>
      createInvitation(h.db, {
        firmId: firm.firmId,
        email: "d3@example.com",
        inviteeType: "internal",
        role: "accountant",
        createdBy: firm.owner.userId,
      }),
    SeatLimitError,
  );
});
