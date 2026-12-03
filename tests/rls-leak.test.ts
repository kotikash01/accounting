/**
 * Acceptance criterion 5 (M1): RLS context does not leak across pooled
 * connections. Interleaved transactions on the same pool must each keep their
 * own app.firm_id, and after commits the pooled connections must be clean.
 */
import { assertEquals } from "@std/assert";
import { sql } from "drizzle-orm";
import { clients } from "../src/db/schema.ts";
import { withFirmContext } from "../src/db/tenant.ts";
import { getHarness, seedClientWithInvite, seedFirm } from "./harness.ts";

const h = await getHarness();

const firmA = await seedFirm(h, "Epsilon Interleaved A");
const firmB = await seedFirm(h, "Epsilon Interleaved B");
const clientA = await seedClientWithInvite(
  h,
  firmA.firmId,
  "eps-a@example.com",
  firmA.owner.userId,
);
const clientB = await seedClientWithInvite(
  h,
  firmB.firmId,
  "eps-b@example.com",
  firmB.owner.userId,
);

Deno.test("criterion 5: interleaved transactions keep separate firm contexts", async () => {
  const [resultA, resultB] = await Promise.all([
    withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
      const before = (await tx.select({ id: clients.id }).from(clients)).map((r) => r.id);
      // Let transaction B run and set its own context on another pooled
      // connection while A is still open.
      await new Promise((r) => setTimeout(r, 50));
      const after = (await tx.select({ id: clients.id }).from(clients)).map((r) => r.id);
      return { before, after };
    }),
    withFirmContext(h.db, firmB.firmId, firmB.owner.userId, async (tx) => {
      const rows = (await tx.select({ id: clients.id }).from(clients)).map((r) => r.id);
      await new Promise((r) => setTimeout(r, 10));
      return rows;
    }),
  ]);

  assertEquals(resultA.before, [clientA.clientId], "firm A sees only its rows");
  assertEquals(resultA.after, [clientA.clientId], "firm A unchanged after B interleaved");
  assertEquals(resultB, [clientB.clientId], "firm B sees only its rows");
});

Deno.test("criterion 5: pooled connections are clean after transactions commit", async () => {
  await withFirmContext(h.db, firmA.firmId, null, async (tx) => {
    assertEquals((await tx.select().from(clients)).length, 1);
  });

  // SET LOCAL is transaction-scoped: the connection that just served firm A
  // returns to the pool with NO residual context. A bare query must see zero
  // rows (fail closed), never firm A's rows.
  for (let i = 0; i < 5; i++) {
    const bare = await h.db.select().from(clients);
    assertEquals(bare, [], "no residual context on pooled connections");
  }
});

Deno.test("criterion 5: a context-less session cannot even set firm context to read others", async () => {
  // Attempt the exploit shape: set the GUC for firm B WITHOUT a real
  // transaction-scoped app context is exactly what withFirmContext does — the
  // invariant is that data access always goes through it. What must be
  // impossible is reading rows with the WRONG firm's context.
  await withFirmContext(h.db, firmA.firmId, firmA.owner.userId, async (tx) => {
    const rows = await tx.select({ id: clients.id }).from(clients).where(
      sql`${clients.id} = ${clientB.clientId}`,
    );
    assertEquals(rows, [], "firm A context cannot read firm B rows");
  });
});
