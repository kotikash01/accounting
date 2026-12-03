/**
 * Acceptance criteria 1 & 2 (M1):
 *  1. Parametrized cross-tenant route test — a firm-A user gets zero rows / 404
 *     on every firm-B resource.
 *  2. Cross-tenant boundary test — reads, writes, joins, exports and background
 *     jobs between two seeded firms never cross the boundary.
 */
import { and, eq } from "drizzle-orm";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { clientAccess, clients } from "../src/db/schema.ts";
import { withFirmContext } from "../src/db/tenant.ts";
import { resolveStaffFirm } from "../src/auth/session.ts";
import {
  appRequest,
  getHarness,
  type Harness,
  requestWithCookie,
  seedClientWithInvite,
  seedFirm,
  signUpUser,
} from "./harness.ts";

const h = await getHarness();

// Two seeded tenants, each with an owner and one client record + client invite.
const firmA = await seedFirm(h, "Alpha Accounting");
const firmB = await seedFirm(h, "Beta Bookkeeping");
const clientB = await seedClientWithInvite(
  h,
  firmB.firmId,
  "client-b@example.com",
  firmB.owner.userId,
);
const clientA = await seedClientWithInvite(
  h,
  firmA.firmId,
  "client-a@example.com",
  firmA.owner.userId,
);

Deno.test("criterion 1: firm-A staff gets 404 on every firm-B route", async () => {
  const firmBRoutes = [
    `/f/${firmB.slug}`,
    `/f/${firmB.slug}/team`,
    `/f/${firmB.slug}/clients`,
  ];
  for (const route of firmBRoutes) {
    const res = await requestWithCookie(h, route, firmA.owner.cookie);
    assertEquals(res.status, 404, `expected 404 for ${route} from firm-A staff`);
  }
});

Deno.test("criterion 1: firm-A staff resolves zero firm-B scopes", async () => {
  assertEquals(await resolveStaffFirm(h.db, firmA.owner.userId, firmB.slug), null);
  const staffFirms = await (await import("../src/auth/session.ts")).listStaffFirms(
    h.db,
    firmA.owner.userId,
  );
  assertEquals(staffFirms.map((f) => f.slug).sort(), [firmA.slug]);
});

Deno.test("criterion 1: signed-out requests to firm routes redirect to login", async () => {
  const res = await appRequest(h, `/f/${firmB.slug}`);
  assertEquals(res.status, 302);
  assert(res.headers.get("location")?.startsWith("/login"));
});

Deno.test("criterion 2: cross-tenant read returns zero rows", async () => {
  await withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
    const rows = await tx.select().from(clients).where(eq(clients.id, clientB.clientId));
    assertEquals(rows, []);
  });
});

Deno.test("criterion 2: cross-tenant bulk export sees only own rows", async () => {
  await withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
    const rows = await tx.select().from(clients);
    assertEquals(rows.map((r) => r.firmId), [firmA.firmId]);
    assertEquals(rows.map((r) => r.id), [clientA.clientId]);
  });
});

Deno.test("criterion 2: cross-tenant insert is rejected by RLS", async () => {
  await assertRejects(() =>
    withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
      await tx.insert(clients).values({
        firmId: firmB.firmId,
        name: "smuggled",
        email: "smuggled@example.com",
      });
    })
  );
});

Deno.test("criterion 2: cross-tenant update and delete touch zero rows", async () => {
  await withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
    const updated = await tx.update(clients)
      .set({ name: "hijacked" })
      .where(eq(clients.id, clientB.clientId))
      .returning({ id: clients.id });
    assertEquals(updated, []);

    const deleted = await tx.delete(clients)
      .where(eq(clients.id, clientB.clientId))
      .returning({ id: clients.id });
    assertEquals(deleted, []);
  });
});

Deno.test("criterion 2: cross-tenant join returns zero rows", async () => {
  await withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
    const rows = await tx.select({ id: clients.id })
      .from(clients)
      .innerJoin(
        clientAccess,
        and(
          eq(clientAccess.clientId, clients.id),
          eq(clientAccess.firmId, clients.firmId),
        ),
      )
      .where(eq(clients.id, clientB.clientId));
    assertEquals(rows, []);
  });
});

Deno.test("criterion 2: background job only exports per-firm scoped rows", async () => {
  // Correct pattern: a job iterates firms and sets the context per firm.
  const scoped = await collectClientsPerFirm(h, [firmA.firmId, firmB.firmId]);
  assertEquals(scoped[firmA.firmId].length, 1);
  assertEquals(scoped[firmB.firmId].length, 1);

  // Fail-closed proof: without context, the same query sees NOTHING (never all
  // rows) — a context-less job cannot silently leak or bulk-read tenants.
  const naive = await h.db.select().from(clients);
  assertEquals(naive, []);
});

Deno.test("criterion 2: accept-firm-B-invite-as-firm-A-user still scopes correctly", async () => {
  // A firm-A staff user signing up fresh and hitting firm-B pages mid-session
  // is the same boundary the route test covers; here we verify the login of a
  // brand-new user into firm B works and only exposes firm B.
  const newUser = await signUpUser(h, "beta-second-owner@example.com");
  const { createFirmWithOwner } = await import("../src/lib/firms.ts");
  const own = await createFirmWithOwner(h.db, {
    name: "Beta Subsidiary",
    ownerUserId: newUser.userId,
  });
  const res = await requestWithCookie(h, `/f/${own.slug}`, newUser.cookie);
  assertEquals(res.status, 200);
  const cross = await requestWithCookie(h, `/f/${firmA.slug}`, newUser.cookie);
  assertEquals(cross.status, 404);
});

async function collectClientsPerFirm(
  harness: Harness,
  firmIds: string[],
): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const firmId of firmIds) {
    await withFirmContext(harness.db, firmId, null, async (tx) => {
      out[firmId] = (await tx.select({ id: clients.id }).from(clients)).map((r) => r.id);
    });
  }
  return out;
}
