import { eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clientAccess, clients, firmMemberships, firms } from "../db/schema.ts";
import { planSeats } from "./plans.ts";
import { slugify } from "./slug.ts";

export interface CreateFirmInput {
  name: string;
  ownerUserId: string;
  ownerRole?: "owner";
  plan?: string;
}

export interface CreatedFirm {
  firmId: string;
  slug: string;
  seatLimit: number;
}

/**
 * Firm signup: create the workspace plus the owner membership in one
 * transaction. The firm id is generated here so it can be written into the
 * transaction's RLS context before the insert (WITH CHECK matches).
 */
export async function createFirmWithOwner(
  db: Db,
  input: CreateFirmInput,
): Promise<CreatedFirm> {
  const seatLimit = planSeats(input.plan ?? "starter");
  const firmId = crypto.randomUUID();

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);

    // Slug collision is resolved with a numeric suffix.
    const base = slugify(input.name);
    let slug = base;
    for (let attempt = 0; attempt < 10; attempt++) {
      const existing = await tx.select({ id: firms.id }).from(firms).where(eq(firms.slug, slug));
      if (existing.length === 0) break;
      slug = `${base}-${attempt + 2}`;
    }

    await tx.insert(firms).values({
      id: firmId,
      name: input.name,
      slug,
      seatLimit,
    });

    await tx.insert(firmMemberships).values({
      firmId,
      userId: input.ownerUserId,
      role: input.ownerRole ?? "owner",
      status: "active",
    });

    return { firmId, slug, seatLimit };
  });
}

/** Firm admin creates a client record; access records are explicit, never implied. */
export async function createClientWithAccess(
  db: Db,
  firmId: string,
  client: { name: string; email: string },
  accessUserId?: string,
): Promise<string> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${firmId}, true)`);
    const [row] = await tx.insert(clients).values({
      firmId,
      name: client.name,
      email: client.email.trim().toLowerCase(),
    }).returning({ id: clients.id });
    if (accessUserId) {
      await tx.insert(clientAccess).values({
        firmId,
        clientId: row.id,
        userId: accessUserId,
      });
    }
    return row.id;
  });
}
