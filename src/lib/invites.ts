import { and, eq, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { clientAccess, firmMemberships, firms, invitations, seatEvents } from "../db/schema.ts";
import type { InviteeType } from "../db/schema.ts";

export const INVITE_TTL_DAYS = 7;

/** Raised when the firm is at its plan's seat limit (409 + upgrade prompt). */
export class SeatLimitError extends Error {}

/** Raised for unknown, used, revoked, or expired tokens — one opaque error. */
export class InvalidInvitationError extends Error {}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export function newInviteToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  // base64url: URL-safe for invite links.
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_")
    .replace(/=+$/, "");
}

export interface CreateInvitationInput {
  firmId: string;
  email: string;
  inviteeType: InviteeType;
  role: string;
  clientId?: string | null;
  createdBy: string;
}

/**
 * Create an invitation. Seat accounting runs inside ONE transaction that locks
 * the firm row first: pending internal invitations reserve a seat, so two
 * concurrent invites cannot both observe the last free seat (spec, Seat billing).
 */
export async function createInvitation(
  db: Db,
  input: CreateInvitationInput,
): Promise<{ invitationId: string; rawToken: string }> {
  const rawToken = newInviteToken();
  const tokenHash = hashToken(rawToken);
  const email = input.email.trim().toLowerCase();

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.firm_id', ${input.firmId}, true)`);

    if (input.inviteeType === "internal") {
      const seatUse = await internalSeatUse(tx, input.firmId);
      if (seatUse.used >= seatUse.limit) {
        throw new SeatLimitError(
          `Seat limit reached (${seatUse.used}/${seatUse.limit}); upgrade the plan to invite more accountants.`,
        );
      }
    }

    const [invitation] = await tx.insert(invitations).values({
      firmId: input.firmId,
      email,
      inviteeType: input.inviteeType,
      role: input.role,
      clientId: input.clientId ?? null,
      tokenHash,
      createdBy: input.createdBy,
      expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000),
    }).returning({ id: invitations.id });

    await tx.insert(seatEvents).values({
      firmId: input.firmId,
      change: input.inviteeType === "internal" ? 1 : 0,
      fromCount: 0,
      toCount: 0,
      reason: `invitation_created:${input.inviteeType}`,
      actorId: input.createdBy,
    }).onConflictDoNothing();

    return { invitationId: invitation.id, rawToken };
  });
}

interface SeatUse {
  used: number;
  limit: number;
}

async function internalSeatUse(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  firmId: string,
): Promise<SeatUse> {
  // Lock the firm row: serializes concurrent seat checks on the same firm.
  const [firm] = await tx.select({ seatLimit: firms.seatLimit }).from(firms).where(
    eq(firms.id, firmId),
  ).for("update");
  if (!firm) throw new InvalidInvitationError("firm not found");

  const [memberCount] = await tx.select({ n: sql<number>`count(*)::int` })
    .from(firmMemberships)
    .where(and(eq(firmMemberships.firmId, firmId), eq(firmMemberships.status, "active")));

  const [inviteCount] = await tx.select({ n: sql<number>`count(*)::int` })
    .from(invitations)
    .where(and(
      eq(invitations.firmId, firmId),
      eq(invitations.inviteeType, "internal"),
      isNull(invitations.usedAt),
      isNull(invitations.revokedAt),
    ));

  return { used: memberCount.n + inviteCount.n, limit: firm.seatLimit };
}

/**
 * Redeem a raw invite token for the given (already authenticated) user.
 *
 * The token is single-use: the invitation row is locked FOR UPDATE inside the
 * transaction and marked used atomically, so a second redemption — sequential
 * or concurrent — fails. Capacity is re-checked at acceptance: the reservation
 * created at invite time is verified against reality before a membership lands.
 */
export async function redeemInvitation(
  db: Db,
  userId: string,
  rawToken: string,
): Promise<{ firmId: string; inviteeType: InviteeType }> {
  const tokenHash = hashToken(rawToken);

  return await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.invite_token', ${tokenHash}, true)`);

    const [invitation] = await tx.select().from(invitations).where(
      eq(invitations.tokenHash, tokenHash),
    ).for("update");
    if (!invitation) throw new InvalidInvitationError("invalid invitation token");

    if (
      invitation.usedAt !== null || invitation.revokedAt !== null ||
      invitation.expiresAt.getTime() < Date.now()
    ) {
      throw new InvalidInvitationError("invalid invitation token");
    }

    // From here on the transaction acts as the firm the token belongs to. The
    // firm id comes from the token-verified row — never from the request.
    await tx.execute(sql`select set_config('app.firm_id', ${invitation.firmId}, true)`);

    if (invitation.inviteeType === "internal") {
      const seatUse = await internalSeatUse(tx, invitation.firmId);
      if (seatUse.used >= seatUse.limit) {
        throw new SeatLimitError("seat limit reached before acceptance");
      }
      await tx.insert(firmMemberships).values({
        firmId: invitation.firmId,
        userId,
        role: invitation.role as "admin" | "accountant",
        status: "active",
      });
    } else {
      if (invitation.clientId === null) {
        throw new InvalidInvitationError("client invitation is missing its client record");
      }
      await tx.insert(clientAccess).values({
        firmId: invitation.firmId,
        clientId: invitation.clientId,
        userId,
      });
    }

    await tx.update(invitations)
      .set({ usedAt: new Date() })
      .where(eq(invitations.tokenHash, tokenHash));

    await tx.insert(seatEvents).values({
      firmId: invitation.firmId,
      change: invitation.inviteeType === "internal" ? 1 : 0,
      fromCount: 0,
      toCount: 0,
      reason: `invitation_redeemed:${invitation.inviteeType}`,
      actorId: userId,
    });

    return { firmId: invitation.firmId, inviteeType: invitation.inviteeType };
  });
}
